"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { signOut } from "firebase/auth";
import { auth, subscribeToAuthUser } from "@/app/lib/firebase";
import { crmRequest } from "@/app/lib/crm-data";
import { registerSessionReset } from "@/app/lib/session-cache";
import { getCurrentProfile } from "@/app/lib/crm-data";
import { normalizeRole, roleLabel } from "@/app/lib/roles";
import BrandLogo from "@/app/brand-logo";

// Restricted Banker dashboard. A banker never reaches CrmWorkspace: the only
// data this page renders comes from the "banker-scope" endpoint, which returns
// solely the clients assigned to the banker's own assignedEmployeeId (and the
// payments of those clients). Any other endpoint a banker calls is rejected in
// the data layer, so URL tampering or a hand-crafted request yields nothing.

const bankerSections = ["My Clients", "Payments"];

function formatMoney(value) {
  return `Rs. ${Number(value || 0).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

export default function BankerDashboardPage() {
  const router = useRouter();
  const [state, setState] = useState({ status: "loading", session: null });
  const [activeNav, setActiveNav] = useState("My Clients");
  const [scope, setScope] = useState(null);
  const [scopeError, setScopeError] = useState("");
  const [isLoadingScope, setIsLoadingScope] = useState(true);
  const userRef = useRef(null);

  const loadScope = useCallback(async (user) => {
    setIsLoadingScope(true);
    setScopeError("");
    try {
      const result = await crmRequest(user, "banker-scope", "GET");
      setScope(result);
    } catch (error) {
      setScopeError(error.message);
      setScope({ clients: [], payments: [], assignedEmployeeName: "" });
    } finally {
      setIsLoadingScope(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    return subscribeToAuthUser(async (user) => {
      if (!user) {
        router.replace("/login");
        return;
      }
      userRef.current = user;
      try {
        const profile = await getCurrentProfile(user);
        if (
          profile.status !== "active" ||
          normalizeRole(profile.role) !== "banker"
        ) {
          router.replace("/");
          return;
        }
        const session = {
          uid: user.uid,
          name: profile.name,
          email: profile.email,
          role: "banker",
          roleLabel: roleLabel("banker"),
          assignedEmployeeId: profile.assignedEmployeeId || "",
        };
        if (!cancelled) setState({ status: "allowed", session });
        await loadScope(user);
      } catch {
        router.replace("/login");
      }
    });
  }, [router, loadScope]);

  useEffect(
    () => () => {
      cancelled = true;
    },
    [],
  );

  const session = state.session;

  const totalAmount = (scope?.clients || []).reduce(
    (total, client) => total + (Number(client.amount) || 0),
    0,
  );
  const receivedTotal = (scope?.clients || []).reduce(
    (total, client) => total + (Number(client.received) || 0),
    0,
  );
  const pendingCount = (scope?.clients || []).filter(
    (client) => client.payment !== "Received",
  ).length;
  const receivedCount = (scope?.clients || []).length - pendingCount;

  return (
    <main className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <BrandLogo />
          <div>
            <strong>
              Professional
              <br />
              Tax Partner
            </strong>
            <span>Banker portal</span>
          </div>
        </div>
        <div className="workspace-label">Workspace</div>
        <nav className="nav-list" aria-label="Banker navigation">
          {bankerSections.map((label) => (
            <button
              key={label}
              className={`nav-item ${activeNav === label ? "active" : ""}`}
              onClick={() => setActiveNav(label)}
            >
              <span>{label}</span>
              <b className="nav-count">
                {label === "My Clients"
                  ? (scope?.clients || []).length
                  : (scope?.payments || []).length}
              </b>
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <div className="user-mini">
            <div className="avatar avatar-teal">
              {(session?.name || "?")
                .split(/\s+/)
                .map((part) => part[0])
                .join("")
                .slice(0, 2)
                .toUpperCase()}
            </div>
            <div>
              <strong>{session?.name || "Banker"}</strong>
              <span>Banker</span>
            </div>
            <button
              className="logout-button"
              onClick={async () => {
                await signOut(auth);
                router.replace("/login");
              }}
            >
              Log out
            </button>
          </div>
        </div>
      </aside>

      <section className="main-content">
        <header className="topbar">
          <div className="breadcrumb">
            <span>Banker portal</span>
            <strong>{activeNav}</strong>
          </div>
          <div className="top-actions">
            <div className="secure-tag">
              <span className="secure-dot" /> Data access: assigned employee
              only
            </div>
            <div className="top-avatar">
              {(session?.name || "?").slice(0, 2).toUpperCase()}
            </div>
          </div>
        </header>
        <div className="content-wrap">
          {(scopeError || state.status === "loading") &&
          state.status === "loading" ? (
            <div className="empty-state">Loading your assigned records...</div>
          ) : null}
          {scopeError && (
            <div className="empty-state" role="alert">
              {scopeError}
            </div>
          )}
          {session && (
            <>
              <div className="welcome-row">
                <div>
                  <p className="eyebrow">Banker dashboard</p>
                  <h1>Welcome, {session.name.split(" ")[0]}</h1>
                  <p className="subheading">
                    {scope?.assignedEmployeeName
                      ? `Scoped to the clients of ${scope.assignedEmployeeName}.`
                      : "No employee is assigned to this banker account yet."}
                  </p>
                </div>
                <div className="role-select role-static">
                  <span>Signed in as</span>
                  <strong>Banker</strong>
                </div>
              </div>

              <section className="live-stat-grid">
                <article>
                  <span>My Clients</span>
                  <strong>{(scope?.clients || []).length}</strong>
                </article>
                <article>
                  <span>Pending Payments</span>
                  <strong>{pendingCount}</strong>
                </article>
                <article>
                  <span>Received Payments</span>
                  <strong>{receivedCount}</strong>
                </article>
                <article>
                  <span>Total Amount</span>
                  <strong>{formatMoney(totalAmount)}</strong>
                </article>
              </section>
              <section className="live-stat-grid">
                <article>
                  <span>Total received</span>
                  <strong>{formatMoney(receivedTotal)}</strong>
                </article>
                <article>
                  <span>Outstanding</span>
                  <strong>
                    {formatMoney(Math.max(totalAmount - receivedTotal, 0))}
                  </strong>
                </article>
                <article>
                  <span>Payments recorded</span>
                  <strong>{(scope?.payments || []).length}</strong>
                </article>
                <article>
                  <span>Access</span>
                  <strong>Read-only</strong>
                </article>
              </section>

              {activeNav === "My Clients" ? (
                <section className="panel clients-panel">
                  <div className="panel-heading clients-heading">
                    <div>
                      <h2>My Clients</h2>
                      <p>Clients assigned to your linked employee</p>
                    </div>
                  </div>
                  <div className="table-scroll">
                    <table>
                      <thead>
                        <tr>
                          <th>Client</th>
                          <th>Service</th>
                          <th>Total Amount</th>
                          <th>Received</th>
                          <th>Remaining</th>
                          <th>Payment Status</th>
                          <th>Work Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(scope?.clients || []).map((client) => (
                          <tr key={client.id}>
                            <td>
                              <strong>{client.name}</strong>
                              <span
                                style={{
                                  display: "block",
                                  fontSize: 12,
                                  color: "#6b7280",
                                }}
                              >
                                {client.id}
                              </span>
                            </td>
                            <td>{client.provider || "-"}</td>
                            <td>{formatMoney(client.amount)}</td>
                            <td>{formatMoney(client.received)}</td>
                            <td>{formatMoney(client.remaining)}</td>
                            <td>
                              <span
                                className={`payment-badge ${String(client.payment || "pending").toLowerCase()}`}
                              >
                                {client.payment || "Pending"}
                              </span>
                            </td>
                            <td>
                              <span
                                className={`status-badge ${String(
                                  client.status || "pending",
                                )
                                  .toLowerCase()
                                  .replace(" ", "-")}`}
                              >
                                {client.status || "Pending"}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {!isLoadingScope && (scope?.clients || []).length === 0 && (
                      <div className="empty-state">
                        No assigned clients yet.
                      </div>
                    )}
                  </div>
                </section>
              ) : (
                <section className="panel clients-panel">
                  <div className="panel-heading clients-heading">
                    <div>
                      <h2>Payments</h2>
                      <p>
                        Payment records of your assigned employee&apos;s clients
                      </p>
                    </div>
                  </div>
                  <div className="table-scroll">
                    <table>
                      <thead>
                        <tr>
                          <th>Client Name</th>
                          <th>Service</th>
                          <th>Total Amount</th>
                          <th>Received Amount</th>
                          <th>Remaining Amount</th>
                          <th>Payment Status</th>
                          <th>Payment Date</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(scope?.payments || []).map((payment) => {
                          const client = (scope?.clients || []).find(
                            (item) => item.id === payment.clientId,
                          );
                          return (
                            <tr key={payment.id}>
                              <td>
                                {client?.name || payment.clientName || "-"}
                              </td>
                              <td>{client?.provider || "-"}</td>
                              <td>{formatMoney(client?.amount ?? 0)}</td>
                              <td>
                                {formatMoney(Number(payment.amount) || 0)}
                              </td>
                              <td>{formatMoney(client?.remaining ?? 0)}</td>
                              <td>
                                <span
                                  className={`payment-badge ${client?.payment === "Received" ? "received" : "pending"}`}
                                >
                                  {client?.payment || "Pending"}
                                </span>
                              </td>
                              <td>{payment.date || "-"}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                    {!isLoadingScope &&
                      (scope?.payments || []).length === 0 && (
                        <div className="empty-state">
                          No payment records in your scope yet.
                        </div>
                      )}
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      </section>
    </main>
  );
}
