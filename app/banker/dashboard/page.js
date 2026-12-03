"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { signOut } from "firebase/auth";
import { doc, onSnapshot } from "firebase/firestore";
import { auth, db, subscribeToAuthUser } from "@/app/lib/firebase";
import {
  crmRequest,
  getCurrentProfile,
  primeProfileCache,
} from "@/app/lib/crm-data";
import { normalizeRole, roleLabel } from "@/app/lib/roles";
import BrandLogo from "@/app/brand-logo";

// Restricted Banker dashboard. A banker never reaches CrmWorkspace: the only
// data this page renders comes from the "banker-scope" endpoint, which returns
// solely clients created by the banker for its assigned employees
// (and payments of those clients). Firestore rules enforce that ownership and
// assignment on direct reads too.

const bankerSections = ["My Clients", "Payments"];

function bankerAssignments(profile) {
  const savedIds = Array.isArray(profile.assignedEmployeeIds)
    ? profile.assignedEmployeeIds
    : [];
  const legacyId = String(profile.assignedEmployeeId || "");
  const ids = [...new Set(
    (savedIds.length ? savedIds : legacyId ? [legacyId] : [])
      .filter((uid) => typeof uid === "string" && uid),
  )];
  const savedNames = Array.isArray(profile.assignedEmployeeNames)
    ? profile.assignedEmployeeNames
    : [];
  return ids.map((uid, index) => ({
    uid,
    name:
      savedNames[index] ||
      (uid === legacyId ? profile.assignedEmployeeName : "") ||
      "Assigned employee",
  }));
}

function BankerNavIcon({ name, size = 17 }) {
  const paths = {
    clients: (
      <>
        <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
        <circle cx="9" cy="7" r="4" />
        <path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" />
      </>
    ),
    payments: (
      <>
        <rect x="2" y="5" width="20" height="14" rx="2" />
        <path d="M2 10h20M6 15h3" />
      </>
    ),
    plus: <path d="M12 5v14m-7-7h14" />,
    support: (
      <>
        <circle cx="12" cy="12" r="10" />
        <path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3m.1 4h.01" />
      </>
    ),
  };

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[name]}
    </svg>
  );
}

function emptyClientForm(assignedTo = "") {
  return {
    date: new Date().toISOString().slice(0, 10),
    workTime: new Date().toTimeString().slice(0, 5),
    name: "",
    provider: "",
    cell: "",
    cnic: "",
    pin: "",
    password: "",
    email: "",
    work: "",
    description: "",
    amount: "",
    assignedTo,
  };
}

function formatMoney(value) {
  return `Rs. ${Number(value || 0).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

export default function BankerDashboardPage() {
  const router = useRouter();
  const [state, setState] = useState({ status: "loading", session: null });
  const [activeNav, setActiveNav] = useState("My Clients");
  const [searchQuery, setSearchQuery] = useState("");
  const [scope, setScope] = useState(null);
  const [scopeError, setScopeError] = useState("");
  const [isLoadingScope, setIsLoadingScope] = useState(true);
  const [isAddClientOpen, setIsAddClientOpen] = useState(false);
  const [isSavingClient, setIsSavingClient] = useState(false);
  const [clientForm, setClientForm] = useState(emptyClientForm);
  const [clientFormError, setClientFormError] = useState("");
  const [clientEditForm, setClientEditForm] = useState(null);
  const [isSavingClientEdit, setIsSavingClientEdit] = useState(false);
  const [clientEditError, setClientEditError] = useState("");
  const [clientToDelete, setClientToDelete] = useState(null);
  const [isDeletingClient, setIsDeletingClient] = useState(false);
  const [clientDeleteError, setClientDeleteError] = useState("");
  const userRef = useRef(null);
  const scopeRequestRef = useRef(0);

  const loadScope = useCallback(async (user) => {
    const requestId = ++scopeRequestRef.current;
    setIsLoadingScope(true);
    setScopeError("");
    try {
      const result = await crmRequest(user, "banker-scope", "GET");
      if (requestId === scopeRequestRef.current) setScope(result);
    } catch (error) {
      if (requestId === scopeRequestRef.current) {
        setScopeError(error.message);
        setScope({ clients: [], payments: [], assignedEmployeeName: "" });
      }
    } finally {
      if (requestId === scopeRequestRef.current) setIsLoadingScope(false);
    }
  }, []);

  // Held in a ref so the cleanup effect below can set it on unmount — a plain
  // `let` inside the effect body left the cleanup's `cancelled = true`
  // referencing an undefined variable and crashed the banker login render.
  const cancelledRef = useRef(false);

  // One bootstrap path shared by the mount effect and the auth subscription.
  // The subscription alone could leave the screen stuck on "Loading your
  // assigned records..." when the auth event arrived before this page mounted
  // or the profile read failed silently; running the bootstrap directly for an
  // already-signed-in user (and surfacing any error) removes that dead end.
  const bootstrap = useCallback(
    async (user) => {
      if (!user || cancelledRef.current) return;
      userRef.current = user;
      try {
        const profile = await getCurrentProfile(user);
        if (profile.status !== "active" || normalizeRole(profile.role) !== "banker") {
          await signOut(auth);
          router.replace("/login");
          return;
        }
        const assignedEmployees = bankerAssignments(profile);
        const nextSession = {
          uid: user.uid,
          name: profile.name,
          email: profile.email,
          role: "banker",
          roleLabel: roleLabel("banker"),
          assignedEmployees,
          assignedEmployeeIds: assignedEmployees.map((employee) => employee.uid),
          assignedEmployeeNames: assignedEmployees.map((employee) => employee.name),
          assignedEmployeeId: assignedEmployees[0]?.uid || "",
          assignedEmployeeName: assignedEmployees[0]?.name || "",
        };
        if (!cancelledRef.current) {
          setState({ status: "allowed", session: nextSession });
        }
        await loadScope(user);
      } catch (error) {
        // Never leave the dashboard on an empty loading state: surface the
        // reason (rules not deployed yet, network, deactivated account) so the
        // banker and the Admin can act on it.
        if (!cancelledRef.current) {
          setScopeError(error?.message || "Could not load your banker session. Please sign in again.");
          setIsLoadingScope(false);
        }
      }
    },
    [router, loadScope],
  );

  useEffect(() => {
    // If auth already resolved before this page mounted, the subscription below
    // may not fire again soon enough — load immediately for the signed-in user.
    // Queued so the bootstrap runs after render rather than synchronously
    // inside the effect body (a cascading-render lint violation).
    // React StrictMode runs every effect mount → cleanup → mount again in dev.
    // The first cycle's unmount cleanup set cancelledRef to true, and nothing
    // ever reset it, so the second bootstrap exited immediately and the page
    // stayed on "Loading your assigned records..." forever. Reset the flag at
    // the start of each mount so the remounted effect can run.
    cancelledRef.current = false;
    if (auth.currentUser) {
      const pending = Promise.resolve().then(() => bootstrap(auth.currentUser));
      return () => { void pending; };
    }
    return subscribeToAuthUser((user) => {
      if (!user) {
        scopeRequestRef.current += 1;
        userRef.current = null;
        setScope({ clients: [], payments: [], assignedEmployeeName: "" });
        setState({ status: "loading", session: null });
        router.replace("/login");
        return;
      }
      scopeRequestRef.current += 1;
      userRef.current = user;
      setScope(null);
      setIsLoadingScope(true);
      setState({ status: "loading", session: null });
      bootstrap(user);
    });
  }, [bootstrap, router]);

  useEffect(
    () => () => {
      cancelledRef.current = true;
    },
    [],
  );

  const session = state.session;
  const sessionAssignmentsKey = JSON.stringify(session?.assignedEmployees || []);

  useEffect(() => {
    if (state.status !== "allowed" || !session?.uid || !userRef.current) return;
    const user = userRef.current;
    return onSnapshot(
      doc(db, "users", session.uid),
      (snapshot) => {
        if (!snapshot.exists()) {
          scopeRequestRef.current += 1;
          setScope({ clients: [], payments: [], assignedEmployeeName: "" });
          void signOut(auth)
            .then(() => router.replace("/login"))
            .catch((error) => setScopeError(`Could not end the inactive banker session: ${error.message}`));
          return;
        }
        const profile = {
          uid: snapshot.id,
          ...snapshot.data(),
          role: normalizeRole(snapshot.data().role),
        };
        if (profile.status !== "active" || profile.role !== "banker") {
          scopeRequestRef.current += 1;
          setScope({ clients: [], payments: [], assignedEmployeeName: "" });
          setState({ status: "loading", session: null });
          void signOut(auth)
            .then(() => router.replace("/login"))
            .catch((error) => setScopeError(`Could not end the inactive banker session: ${error.message}`));
          return;
        }
        primeProfileCache(profile);
        const assignedEmployees = bankerAssignments(profile);
        const assignedEmployeeIds = assignedEmployees.map((employee) => employee.uid);
        const assignedEmployeeNames = assignedEmployees.map((employee) => employee.name);
        const assignedEmployeeId = assignedEmployeeIds[0] || "";
        const assignedEmployeeName = assignedEmployeeNames[0] || "";
        const scopeChanged =
          JSON.stringify(assignedEmployees) !== sessionAssignmentsKey;
        if (profile.name !== session.name || scopeChanged) {
          setState((current) => {
            if (current.status !== "allowed" || !current.session) return current;
            return {
              status: "allowed",
              session: {
                ...current.session,
                name: profile.name,
                assignedEmployees,
                assignedEmployeeIds,
                assignedEmployeeNames,
                assignedEmployeeId,
                assignedEmployeeName,
              },
            };
          });
        }
        setScopeError("");
        if (scopeChanged) {
          setScope({
            clients: [],
            payments: [],
            assignedEmployees,
            assignedEmployeeName,
          });
          void loadScope(user);
        }
      },
      (error) => {
        scopeRequestRef.current += 1;
        setScope({ clients: [], payments: [], assignedEmployeeName: "" });
        setScopeError(`Could not verify your current banker access: ${error.message}`);
        setIsLoadingScope(false);
      },
    );
  }, [
    loadScope,
    router,
    sessionAssignmentsKey,
    session?.name,
    session?.uid,
    state.status,
  ]);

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
  const outstandingTotal = Math.max(totalAmount - receivedTotal, 0);
  const searchTerm = searchQuery.trim().toLowerCase();
  const visibleClients = (scope?.clients || []).filter((client) =>
    [client.name, client.provider, client.id]
      .filter(Boolean)
      .some((value) => String(value).toLowerCase().includes(searchTerm)),
  );
  const visiblePayments = (scope?.payments || []).filter((payment) => {
    const client = (scope?.clients || []).find(
      (item) => item.id === payment.clientId,
    );
    return [client?.name, client?.provider, payment.clientName, payment.date]
      .filter(Boolean)
      .some((value) => String(value).toLowerCase().includes(searchTerm));
  });

  async function submitBankerClient(event) {
    event.preventDefault();
    const user = userRef.current;
    if (
      !user ||
      !session?.assignedEmployees?.some(
        (employee) => employee.uid === clientForm.assignedTo,
      )
    ) {
      setClientFormError("Choose one of your Admin-assigned employees for this client.");
      return;
    }
    setIsSavingClient(true);
    setClientFormError("");
    try {
      await crmRequest(user, "banker-clients", "POST", {
        ...clientForm,
        totalAmount: Number(clientForm.amount) || 0,
        totalReceived: 0,
        status: "Pending",
      });
      setIsAddClientOpen(false);
      setClientForm(emptyClientForm(session.assignedEmployees[0]?.uid || ""));
      await loadScope(user);
    } catch (error) {
      setClientFormError(`Could not add client: ${error.message}`);
    } finally {
      setIsSavingClient(false);
    }
  }

  function openClientEdit(client) {
    setClientEditForm({
      clientId: client.id,
      assignedTo: client.assignedTo,
      date: client.date || "",
      workTime: client.workTime || "",
      name: client.name || "",
      provider: client.provider || "",
      cell: client.cell || "",
      cnic: client.cnic || "",
      pin: client.pin || "",
      password: client.password || "",
      email: client.email || "",
      work: client.work || "",
      description: client.description || "",
      totalAmount: String(client.amount ?? 0),
      totalReceived: String(client.received ?? 0),
      usedFor: client.usedFor || "",
    });
    setClientEditError("");
  }

  async function submitBankerClientEdit(event) {
    event.preventDefault();
    const user = userRef.current;
    if (
      !user ||
      !session?.assignedEmployeeIds?.includes(clientEditForm?.assignedTo)
    ) {
      setClientEditError("This client is no longer in your assigned scope.");
      return;
    }

    const {
      clientId,
      assignedTo,
      totalAmount,
      totalReceived,
      ...updates
    } = clientEditForm;
    setIsSavingClientEdit(true);
    setClientEditError("");
    try {
      await crmRequest(user, "banker-clients", "PATCH", {
        ...updates,
        clientId,
        action: "edit",
        totalAmount: Number(totalAmount),
        totalReceived: Number(totalReceived),
      });
      setClientEditForm(null);
      await loadScope(user);
    } catch (error) {
      setClientEditError(`Could not save client: ${error.message}`);
    } finally {
      setIsSavingClientEdit(false);
    }
  }

  async function deleteBankerClient() {
    const user = userRef.current;
    if (!user || !clientToDelete || isDeletingClient) return;
    setIsDeletingClient(true);
    setClientDeleteError("");
    try {
      await crmRequest(user, "banker-clients", "PATCH", {
        clientId: clientToDelete.id,
        action: "delete",
      });
      setClientToDelete(null);
      await loadScope(user);
    } catch (error) {
      setClientDeleteError(`Could not delete client: ${error.message}`);
    } finally {
      setIsDeletingClient(false);
    }
  }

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
              <BankerNavIcon
                name={label === "My Clients" ? "clients" : "payments"}
              />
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
          <div className="support-card banker-support-card">
            <div className="support-icon">
              <BankerNavIcon name="support" size={16} />
            </div>
            <strong>Need a hand?</strong>
            <p>Contact your Admin for assignment or access changes.</p>
          </div>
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
              <span className="secure-dot" /> Your clients and payments only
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
                    Only clients you created for your assigned employees are
                    visible here.
                  </p>
                </div>
                <div className="header-actions">
                  <div className="role-select role-static">
                    <span>Signed in as</span>
                    <strong>Banker</strong>
                  </div>
                  {activeNav === "My Clients" && (
                    <button
                      type="button"
                      className="primary-button"
                      disabled={!session.assignedEmployees?.length || isSavingClient}
                      onClick={() => {
                        setClientFormError("");
                        setClientForm((current) => ({
                          ...current,
                          assignedTo: session.assignedEmployees.some(
                            (employee) => employee.uid === current.assignedTo,
                          )
                            ? current.assignedTo
                            : session.assignedEmployees[0]?.uid || "",
                        }));
                        setIsAddClientOpen(true);
                      }}
                    >
                      <BankerNavIcon name="plus" />
                      {isSavingClient ? "Saving..." : "Add client"}
                    </button>
                  )}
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
              <div className="live-panels banker-overview-panels">
                <section className="panel live-status-panel">
                  <div className="panel-heading">
                    <div>
                      <h2>Payment overview</h2>
                      <p>Summary for your clients</p>
                    </div>
                  </div>
                  <div className="live-status-list">
                    <div>
                      <span>Total received</span>
                      <strong>{formatMoney(receivedTotal)}</strong>
                    </div>
                    <div>
                      <span>Outstanding</span>
                      <strong>{formatMoney(outstandingTotal)}</strong>
                    </div>
                    <div>
                      <span>Payments recorded</span>
                      <strong>{(scope?.payments || []).length}</strong>
                    </div>
                  </div>
                </section>
                <section className="panel live-activity-panel">
                  <div className="panel-heading">
                    <div>
                      <h2>Recently added clients</h2>
                      <p>Your latest client records</p>
                    </div>
                  </div>
                  {isLoadingScope ? (
                    <div className="empty-state">Loading your clients...</div>
                  ) : (scope?.clients || []).length ? (
                    <div className="activity-list">
                      {(scope?.clients || []).slice(0, 3).map((client) => (
                        <div className="activity-item" key={client.id}>
                          <div className="activity-icon teal">
                            <BankerNavIcon name="clients" size={15} />
                          </div>
                          <div>
                            <strong>{client.name}</strong>
                            <p>{client.provider || "Client"}</p>
                          </div>
                          <time>{client.date || ""}</time>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="empty-state">No client records yet.</div>
                  )}
                </section>
              </div>

              {activeNav === "My Clients" ? (
                <section className="panel clients-panel">
                  <div className="panel-heading clients-heading">
                    <div>
                      <h2>My Clients</h2>
                      <p>Only your own clients for your assigned employees are shown.</p>
                    </div>
                  </div>
                  {!session.assignedEmployees?.length && (
                    <div className="empty-state">
                      Ask your Admin to assign you to an employee before adding a client.
                    </div>
                  )}
                  <div className="table-toolbar">
                    <label className="search-box banker-search-box">
                      <BankerNavIcon name="clients" size={15} />
                      <input
                        type="search"
                        value={searchQuery}
                        onChange={(event) => setSearchQuery(event.target.value)}
                        placeholder="Search your clients..."
                        aria-label="Search your clients"
                      />
                    </label>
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
                          <th>Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {visibleClients.map((client) => (
                          <tr key={client.id}>
                            <td>
                              <div className="client-cell">
                                <div className="client-avatar mint">
                                  {(client.name || "?")
                                    .split(/\s+/)
                                    .map((part) => part[0])
                                    .join("")
                                    .slice(0, 2)
                                    .toUpperCase()}
                                </div>
                                <div>
                                  <strong>{client.name}</strong>
                                  <span>{client.id}</span>
                                </div>
                              </div>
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
                                <i />
                                {client.status || "Pending"}
                              </span>
                            </td>
                            <td>
                              <div className="client-row-actions">
                                <button
                                  type="button"
                                  className="text-button"
                                  onClick={() => openClientEdit(client)}
                                >
                                  Edit
                                </button>
                                <button
                                  type="button"
                                  className="client-delete-button"
                                  onClick={() => {
                                    setClientDeleteError("");
                                    setClientToDelete(client);
                                  }}
                                >
                                  Delete
                                </button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {!isLoadingScope && visibleClients.length === 0 && (
                      <div className="empty-state">
                        {searchTerm
                          ? "No clients match your search."
                          : "No clients you created are assigned to your current scope yet."}
                      </div>
                    )}
                  </div>
                  <div className="table-footer">
                    <span>
                      Showing <strong>{visibleClients.length}</strong> of{" "}
                      <strong>{(scope?.clients || []).length}</strong> authorized
                      clients
                    </span>
                    <span>Restricted to your own records</span>
                  </div>
                </section>
              ) : (
                <section className="panel clients-panel">
                  <div className="panel-heading clients-heading">
                    <div>
                      <h2>Payments</h2>
                      <p>
                        Payment records for clients you created in your
                        assigned scope — read-only
                      </p>
                    </div>
                  </div>
                  <div className="table-toolbar">
                    <label className="search-box banker-search-box">
                      <BankerNavIcon name="payments" size={15} />
                      <input
                        type="search"
                        value={searchQuery}
                        onChange={(event) => setSearchQuery(event.target.value)}
                        placeholder="Search your payments..."
                        aria-label="Search your payments"
                      />
                    </label>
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
                        {visiblePayments.map((payment) => {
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
                    {!isLoadingScope && visiblePayments.length === 0 && (
                      <div className="empty-state">
                        {searchTerm
                          ? "No payments match your search."
                          : "No payment records in your scope yet."}
                      </div>
                    )}
                  </div>
                  <div className="table-footer">
                    <span>
                      Showing <strong>{visiblePayments.length}</strong> of{" "}
                      <strong>{(scope?.payments || []).length}</strong> authorized
                      payment records
                    </span>
                    <span>Read-only access</span>
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      </section>
      {isAddClientOpen && session && (
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !isSavingClient) {
              setIsAddClientOpen(false);
            }
          }}
        >
          <div
            className="modal-card"
            role="dialog"
            aria-modal="true"
            aria-labelledby="banker-client-form-title"
          >
            <div className="modal-header">
              <div>
                <p className="eyebrow">Client assignment</p>
                <h2 id="banker-client-form-title">Add new client</h2>
              </div>
              <button
                type="button"
                className="modal-close"
                aria-label="Close dialog"
                disabled={isSavingClient}
                onClick={() => setIsAddClientOpen(false)}
              >
                &times;
              </button>
            </div>
            <form onSubmit={submitBankerClient}>
              <div className="form-grid client-form-grid">
                <label>
                  Date
                  <input
                    required
                    type="date"
                    value={clientForm.date}
                    onChange={(event) =>
                      setClientForm({ ...clientForm, date: event.target.value })
                    }
                  />
                </label>
                <label>
                  Work time
                  <input
                    required
                    type="time"
                    value={clientForm.workTime}
                    onChange={(event) =>
                      setClientForm({
                        ...clientForm,
                        workTime: event.target.value,
                      })
                    }
                  />
                </label>
                <label>
                  Client name
                  <input
                    required
                    value={clientForm.name}
                    onChange={(event) =>
                      setClientForm({ ...clientForm, name: event.target.value })
                    }
                  />
                </label>
                <label>
                  Service / provider
                  <input
                    required
                    value={clientForm.provider}
                    onChange={(event) =>
                      setClientForm({
                        ...clientForm,
                        provider: event.target.value,
                      })
                    }
                  />
                </label>
                <label>
                  Assigned employee
                  <select
                    required
                    value={clientForm.assignedTo}
                    onChange={(event) =>
                      setClientForm({
                        ...clientForm,
                        assignedTo: event.target.value,
                      })
                    }
                  >
                    <option value="">Select employee</option>
                    {(session.assignedEmployees || []).map((employee) => (
                      <option key={employee.uid} value={employee.uid}>
                        {employee.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Phone
                  <input
                    required
                    type="tel"
                    inputMode="numeric"
                    maxLength={11}
                    pattern="[0-9]{11}"
                    title="Enter exactly 11 digits."
                    value={clientForm.cell}
                    onChange={(event) =>
                      setClientForm({
                        ...clientForm,
                        cell: event.target.value.replace(/\D/g, "").slice(0, 11),
                      })
                    }
                    placeholder="11 digits"
                  />
                </label>
                <label>
                  CNIC
                  <input
                    required
                    type="tel"
                    inputMode="numeric"
                    maxLength={13}
                    pattern="[0-9]{13}"
                    title="Enter exactly 13 digits."
                    value={clientForm.cnic}
                    onChange={(event) =>
                      setClientForm({
                        ...clientForm,
                        cnic: event.target.value.replace(/\D/g, "").slice(0, 13),
                      })
                    }
                    placeholder="13 digits"
                  />
                </label>
                <label>
                  PIN
                  <input
                    required
                    value={clientForm.pin}
                    onChange={(event) =>
                      setClientForm({ ...clientForm, pin: event.target.value })
                    }
                  />
                </label>
                <label>
                  Client password
                  <input
                    required
                    type="password"
                    minLength={6}
                    autoComplete="new-password"
                    value={clientForm.password}
                    onChange={(event) =>
                      setClientForm({
                        ...clientForm,
                        password: event.target.value,
                      })
                    }
                  />
                </label>
                <label>
                  Email
                  <input
                    required
                    type="email"
                    value={clientForm.email}
                    onChange={(event) =>
                      setClientForm({ ...clientForm, email: event.target.value })
                    }
                  />
                </label>
                <label>
                  Work
                  <input
                    required
                    value={clientForm.work}
                    onChange={(event) =>
                      setClientForm({ ...clientForm, work: event.target.value })
                    }
                  />
                </label>
                <label>
                  Total amount
                  <input
                    required
                    type="number"
                    min="0"
                    value={clientForm.amount}
                    onChange={(event) =>
                      setClientForm({ ...clientForm, amount: event.target.value })
                    }
                  />
                </label>
                <label className="description-field">
                  Description (optional)
                  <textarea
                    rows={3}
                    value={clientForm.description}
                    onChange={(event) =>
                      setClientForm({
                        ...clientForm,
                        description: event.target.value,
                      })
                    }
                  />
                </label>
              </div>
              <p className="form-note">
                This client will be assigned to{" "}
                {session.assignedEmployees?.find(
                  (employee) => employee.uid === clientForm.assignedTo,
                )?.name || "the selected employee"}
                . Initial received amount is zero.
              </p>
              {clientFormError && (
                <p className="form-error" role="alert">
                  {clientFormError}
                </p>
              )}
              <div className="modal-actions">
                <button
                  type="button"
                  className="secondary-button"
                  disabled={isSavingClient}
                  onClick={() => setIsAddClientOpen(false)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="primary-button"
                  disabled={
                    isSavingClient ||
                    !session.assignedEmployees?.some(
                      (employee) => employee.uid === clientForm.assignedTo,
                    )
                  }
                >
                  {isSavingClient ? "Saving..." : "Create client"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {clientEditForm && (
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !isSavingClientEdit) {
              setClientEditForm(null);
            }
          }}
        >
          <div
            className="modal-card"
            role="dialog"
            aria-modal="true"
            aria-labelledby="banker-client-edit-title"
          >
            <div className="modal-header">
              <div>
                <p className="eyebrow">Client record</p>
                <h2 id="banker-client-edit-title">Edit client</h2>
              </div>
              <button
                type="button"
                className="modal-close"
                aria-label="Close dialog"
                disabled={isSavingClientEdit}
                onClick={() => setClientEditForm(null)}
              >
                &times;
              </button>
            </div>
            <form onSubmit={submitBankerClientEdit}>
              <div className="form-grid client-form-grid">
                <label>
                  Date
                  <input
                    required
                    type="date"
                    value={clientEditForm.date}
                    onChange={(event) =>
                      setClientEditForm({
                        ...clientEditForm,
                        date: event.target.value,
                      })
                    }
                  />
                </label>
                <label>
                  Work time
                  <input
                    type="time"
                    value={clientEditForm.workTime}
                    onChange={(event) =>
                      setClientEditForm({
                        ...clientEditForm,
                        workTime: event.target.value,
                      })
                    }
                  />
                </label>
                <label>
                  Client name
                  <input
                    required
                    value={clientEditForm.name}
                    onChange={(event) =>
                      setClientEditForm({
                        ...clientEditForm,
                        name: event.target.value,
                      })
                    }
                  />
                </label>
                <label>
                  Service / provider
                  <input
                    required
                    value={clientEditForm.provider}
                    onChange={(event) =>
                      setClientEditForm({
                        ...clientEditForm,
                        provider: event.target.value,
                      })
                    }
                  />
                </label>
                <label>
                  Phone
                  <input
                    required
                    type="tel"
                    inputMode="numeric"
                    maxLength={11}
                    pattern="[0-9]{11}"
                    title="Enter exactly 11 digits."
                    value={clientEditForm.cell}
                    onChange={(event) =>
                      setClientEditForm({
                        ...clientEditForm,
                        cell: event.target.value.replace(/\D/g, "").slice(0, 11),
                      })
                    }
                  />
                </label>
                <label>
                  CNIC
                  <input
                    required
                    type="tel"
                    inputMode="numeric"
                    maxLength={13}
                    pattern="[0-9]{13}"
                    title="Enter exactly 13 digits."
                    value={clientEditForm.cnic}
                    onChange={(event) =>
                      setClientEditForm({
                        ...clientEditForm,
                        cnic: event.target.value.replace(/\D/g, "").slice(0, 13),
                      })
                    }
                  />
                </label>
                <label>
                  PIN
                  <input
                    value={clientEditForm.pin}
                    onChange={(event) =>
                      setClientEditForm({
                        ...clientEditForm,
                        pin: event.target.value,
                      })
                    }
                  />
                </label>
                <label>
                  Client password
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={clientEditForm.password}
                    onChange={(event) =>
                      setClientEditForm({
                        ...clientEditForm,
                        password: event.target.value,
                      })
                    }
                  />
                </label>
                <label>
                  Email
                  <input
                    type="email"
                    value={clientEditForm.email}
                    onChange={(event) =>
                      setClientEditForm({
                        ...clientEditForm,
                        email: event.target.value,
                      })
                    }
                  />
                </label>
                <label>
                  Work
                  <input
                    value={clientEditForm.work}
                    onChange={(event) =>
                      setClientEditForm({
                        ...clientEditForm,
                        work: event.target.value,
                      })
                    }
                  />
                </label>
                <label>
                  Total amount
                  <input
                    required
                    type="number"
                    min="0"
                    value={clientEditForm.totalAmount}
                    onChange={(event) =>
                      setClientEditForm({
                        ...clientEditForm,
                        totalAmount: event.target.value,
                      })
                    }
                  />
                </label>
                <label>
                  Received amount
                  <input
                    required
                    type="number"
                    min="0"
                    max={clientEditForm.totalAmount}
                    value={clientEditForm.totalReceived}
                    onChange={(event) =>
                      setClientEditForm({
                        ...clientEditForm,
                        totalReceived: event.target.value,
                      })
                    }
                  />
                </label>
                <label>
                  Payment At (optional)
                  <input
                    value={clientEditForm.usedFor}
                    onChange={(event) =>
                      setClientEditForm({
                        ...clientEditForm,
                        usedFor: event.target.value,
                      })
                    }
                    placeholder="e.g. Easypaisa"
                  />
                </label>
                <label className="description-field">
                  Description (optional)
                  <textarea
                    rows={3}
                    value={clientEditForm.description}
                    onChange={(event) =>
                      setClientEditForm({
                        ...clientEditForm,
                        description: event.target.value,
                      })
                    }
                  />
                </label>
              </div>
              <p className="form-note">
                The client remains assigned to its current employee.
              </p>
              {clientEditError && (
                <p className="form-error" role="alert">
                  {clientEditError}
                </p>
              )}
              <div className="modal-actions">
                <button
                  type="button"
                  className="secondary-button"
                  disabled={isSavingClientEdit}
                  onClick={() => setClientEditForm(null)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="primary-button"
                  disabled={isSavingClientEdit}
                >
                  {isSavingClientEdit ? "Saving..." : "Save changes"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {clientToDelete && (
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !isDeletingClient) {
              setClientToDelete(null);
              setClientDeleteError("");
            }
          }}
        >
          <div
            className="modal-card"
            role="dialog"
            aria-modal="true"
            aria-labelledby="banker-client-delete-title"
          >
            <div className="modal-header">
              <div>
                <p className="eyebrow">Client record</p>
                <h2 id="banker-client-delete-title">Delete client permanently?</h2>
              </div>
              <button
                type="button"
                className="modal-close"
                aria-label="Close dialog"
                disabled={isDeletingClient}
                onClick={() => {
                  setClientToDelete(null);
                  setClientDeleteError("");
                }}
              >
                &times;
              </button>
            </div>
            <p className="form-note delete-warning">
              This permanently deletes <strong>{clientToDelete.name}</strong>,
              its payment records, and linked services. This action cannot be
              undone.
            </p>
            {clientDeleteError && (
              <p className="form-error" role="alert">
                {clientDeleteError}
              </p>
            )}
            <div className="modal-actions">
              <button
                type="button"
                className="secondary-button"
                disabled={isDeletingClient}
                onClick={() => {
                  setClientToDelete(null);
                  setClientDeleteError("");
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="danger-button"
                disabled={isDeletingClient}
                onClick={deleteBankerClient}
              >
                {isDeletingClient ? "Deleting..." : "Delete permanently"}
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
