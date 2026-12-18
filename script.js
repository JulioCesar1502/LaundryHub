"use strict";

/* ==========================================================================
   Firebase
   ========================================================================== */
const firebaseConfig = {
    apiKey: "AIzaSyBhFczrctebfGcKIsjc0nuMfkGDTO-cxRY",
    authDomain: "laundryhub-375bb.firebaseapp.com",
    projectId: "laundryhub-375bb",
    storageBucket: "laundryhub-375bb.firebasestorage.app",
    messagingSenderId: "1001797450770",
    appId: "1:1001797450770:web:6fb87a8564a0e5e722accb"
};

// App Check: só aceita acessos vindos do app de verdade (bloqueia scripts/bots).
// Deixe vazio para desativar.
const APP_CHECK_SITE_KEY = "6LcShi0uAAAAAL5xRK4oxjN1XSuo4KuEGa2KeKYw";

firebase.initializeApp(firebaseConfig);

if (APP_CHECK_SITE_KEY && firebase.appCheck) {
    try {
        if (location.hostname === "localhost" || location.hostname === "127.0.0.1") {
            self.FIREBASE_APPCHECK_DEBUG_TOKEN = true; // para testes locais
        }
        firebase.appCheck().activate(new firebase.appCheck.ReCaptchaEnterpriseProvider(APP_CHECK_SITE_KEY), true);
    } catch (err) {
        console.error("App Check init failed:", err);
    }
}

// Notificações com o app fechado: chave pública do servidor (web push / VAPID)
const VAPID_PUBLIC_KEY = "BA3d5kJUh6aqtwfa8jFP2Vsq_RjLPTO5iqpxwC44azPr66nE3VtYa_00C48TMaqw_jz7cFcFpPp6cMdulZ2Y2pg";
const PUSH_CHECK_URL = "/api/push-check";

const auth = firebase.auth();
const db = firebase.firestore();
const machinesCol = db.collection("machines");
const queueCol = db.collection("queue");
const feedbackCol = db.collection("feedback");
const statsCol = db.collection("stats");
const auditCol = db.collection("audit");
const serverTime = () => firebase.firestore.FieldValue.serverTimestamp();
const adminsCol = db.collection("admins");
const nudgesCol = db.collection("nudges");

// Admins entram com usuário + senha. Por baixo, o Firebase precisa de um
// "email": usamos <usuário>@ADMIN_LOGIN_DOMAIN, que ninguém nunca vê.
const ADMIN_LOGIN_DOMAIN = "admins.laundryhub-375bb.firebaseapp.com";
const OWNER_UID = "cN9zoFELAchpL3l3tXCx9Y6KMx23"; // só ele cadastra/remove admins (as regras conferem)
const USERNAME_RE = /^[a-z0-9]+([._-][a-z0-9]+)*$/;
const MIN_ADMIN_PASSWORD = 8;
const AUDIT_KEEP_DAYS = 7; // o log apaga sozinho o que tiver mais que isso (as regras conferem)

/* ==========================================================================
   Constantes
   ========================================================================== */
const MAX_CYCLE_MIN = 240;
const OVERDUE_MS = 10 * 60 * 1000;
const TURN_MS = 15 * 60 * 1000;   // o 1º da fila tem 15 min para ligar depois que a máquina fica livre
const TURN_MARGIN_MS = 15 * 1000; // folga para relógio de celular adiantado (o servidor confere)
const NOTE_MAX = 120;
const DEFAULT_CYCLE_MIN = { washer: 45, dryer: 60 };
const DURATION_PRESETS = [30, 45, 60, 90];
const FEEDBACK_TYPES = [
    { value: "💡 Suggestion", label: "💡 Feature suggestion" },
    { value: "🐛 Bug", label: "🐛 Report a bug" },
    { value: "🧺 Laundry Rule", label: "🧺 Dorm rule / other" }
];

const DORMS = {
    boys: { label: "Boys Dorm", icon: "👦" },
    girls: { label: "Girls Dorm", icon: "👧" },
    test: { label: "Test", icon: "🧪" }
};

const DEFAULT_MACHINES = [
    { id: 1,  dorm: "boys",  name: "Washer 1", type: "washer" },
    { id: 2,  dorm: "boys",  name: "Washer 2", type: "washer" },
    { id: 3,  dorm: "boys",  name: "Dryer 1",  type: "dryer" },
    { id: 4,  dorm: "boys",  name: "Dryer 2",  type: "dryer" },
    { id: 5,  dorm: "girls", name: "Washer 1", type: "washer" },
    { id: 6,  dorm: "girls", name: "Washer 2", type: "washer" },
    { id: 7,  dorm: "girls", name: "Washer 3", type: "washer" },
    { id: 8,  dorm: "girls", name: "Dryer 1",  type: "dryer" },
    { id: 9,  dorm: "girls", name: "Dryer 2",  type: "dryer" },
    { id: 10, dorm: "girls", name: "Dryer 3",  type: "dryer" }
];

// Máquinas de teste (só aparecem com ?test=1). Criadas/apagadas pelo admin.
const TEST_MACHINES = [
    { id: 101, dorm: "test", name: "Test Washer 1", type: "washer" },
    { id: 102, dorm: "test", name: "Test Washer 2", type: "washer" },
    { id: 103, dorm: "test", name: "Test Dryer 1",  type: "dryer" },
    { id: 104, dorm: "test", name: "Test Dryer 2",  type: "dryer" }
];

// Precisa bater com sessionCleared() nas regras do Firestore
const CLEARED_SESSION = { user: "", room: "", ownerUid: null, startTime: null, durationMin: null, reported: false };

const SHIRT_PATH = "M-9 -6 L-4 -8.5 Q0 -5.5 4 -8.5 L9 -6 L11 -1 L6.5 0 L6.5 8 L-6.5 8 L-6.5 0 L-11 -1 Z";
const RING_LEN = 2 * Math.PI * 40;

/* ==========================================================================
   Estado
   ========================================================================== */
const params = new URLSearchParams(location.search);
const testMode = params.has("test");

const store = {
    get(key, fallback = null) {
        try { const v = localStorage.getItem(key); return v === null ? fallback : v; } catch { return fallback; }
    },
    set(key, value) {
        try { localStorage.setItem(key, value); } catch { /* ignore */ }
    }
};

// Dormitório onde a pessoa mora (escolhido na 1ª visita). null = ainda não escolheu.
function homeDorm() {
    const saved = store.get("selectedDorm", "");
    return saved === "boys" || saved === "girls" ? saved : null;
}

function initialDorm() {
    if (testMode) return "test";
    return homeDorm() || "boys";
}

const state = {
    dorm: initialDorm(),
    user: null,
    isAdmin: false,
    adminDorm: "all", // "boys" / "girls" = líder de um dormitório só
    machines: [],
    queue: [],
    loaded: false,
    queueLoaded: false,
    error: null,
    fromCache: false,
    stats: {},
    audit: [],
    auditLoaded: false,
    auditFilter: "all",
    busyDay: null // null = acompanha "hoje" automaticamente (inclusive depois da meia-noite)
};

let unsubscribers = [];
let seeding = false;
let pendingDeepLink = Number(params.get("m")) || null;

/* ==========================================================================
   Utilidades
   ========================================================================== */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

// Escapa texto antes de colocar em HTML (proteção contra XSS)
function esc(value) {
    return String(value ?? "").replace(/[&<>"'`]/g, c => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;", "`": "&#96;"
    })[c]);
}

function fmtDuration(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const mm = String(m).padStart(2, "0");
    const ss = String(s).padStart(2, "0");
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function fmtClock(ms) {
    return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function fmtRelativeMin(ms) {
    const min = Math.max(0, Math.round(ms / 60000));
    if (min < 1) return "now";
    if (min < 60) return `${min} min`;
    const h = Math.floor(min / 60);
    return `${h}h ${String(min % 60).padStart(2, "0")}`;
}

function dormLabel(dorm) {
    return (DORMS[dorm] || DORMS.boys).label;
}

function typeLabel(m) {
    return m.type === "dryer" ? "Dryer" : "Washer";
}

function findMachine(id) {
    return state.machines.find(m => m.id === Number(id));
}

// Cada um vê só o próprio dormitório. Admin dos dois (e o modo de teste) vê todos;
// líder vê o dele.
function isVisibleDorm(dorm) {
    if (dorm === "test") return testMode;
    if (testMode || isFullAdmin()) return true;
    if (state.isAdmin) return dorm === state.adminDorm;
    return dorm === state.dorm;
}

function endTimeOf(m) {
    return m.startTime ? m.startTime + m.durationMin * 60000 : 0;
}

function isMine(m) {
    return !!state.user && m.status === "in-use" && m.ownerUid === state.user.uid;
}

function queueFor(machineId) {
    const key = String(machineId);
    return state.queue
        .filter(e => e.machineId === key)
        .sort((a, b) => a.joinedAt - b.joinedAt || a.docId.localeCompare(b.docId));
}

function myQueueIndex(machineId) {
    if (!state.user) return -1;
    return queueFor(machineId).findIndex(e => e.uid === state.user.uid);
}

// Estado visual de uma máquina num instante
function viewOf(m, now = Date.now()) {
    if (m.status === "available") {
        return { visual: "free", label: "Free" };
    }
    if (m.status === "in-use" && m.startTime && m.durationMin > 0) {
        const end = endTimeOf(m);
        const total = m.durationMin * 60000;
        if (now < end) {
            return {
                visual: m.type === "dryer" ? "drying" : "washing",
                label: m.type === "dryer" ? "Drying" : "Washing",
                remaining: end - now,
                progress: Math.min(1, Math.max(0, (now - m.startTime) / total)),
                end
            };
        }
        return { visual: "done", label: "Done", overdue: now - end, progress: 1, end };
    }
    return { visual: "broken", label: "Out of order" };
}

const isRunning = v => v.visual === "washing" || v.visual === "drying";

// Quando a máquina deve ficar livre (para estimar a fila)
function freeAt(m, now) {
    const v = viewOf(m, now);
    if (v.visual === "free") return now;
    if (isRunning(v)) return v.end;
    if (v.visual === "done") return now + 3 * 60000; // tempo para alguém esvaziar
    return null;
}

function etaFor(m, position, now) {
    const start = freeAt(m, now);
    if (start === null) return null;
    return start + position * DEFAULT_CYCLE_MIN[m.type] * 60000;
}

// A vez do 1º da fila numa máquina livre: 15 min contados de turnSince.
// expired = o prazo passou (para avisos); open = passou com folga, então qualquer um
// pode ligar sem contar como furar fila (o servidor confere a mesma regra).
function turnOf(m, now = Date.now()) {
    if (m.status !== "available" || !m.turnSince) return null;
    const q = queueFor(m.id);
    if (!q.length) return null;
    const deadline = m.turnSince + TURN_MS;
    return {
        head: q[0],
        deadline,
        left: Math.max(0, deadline - now),
        expired: now >= deadline,
        open: now >= deadline + TURN_MARGIN_MS
    };
}

function friendlyError(err) {
    const code = err && err.code;
    if (code === "permission-denied") return "That action isn't allowed right now — the machine may have just changed. Try again.";
    if (code === "unavailable") return "You seem to be offline. Check your connection.";
    if (code === "auth/invalid-credential" || code === "auth/wrong-password" || code === "auth/user-not-found" || code === "auth/invalid-email") return "Wrong username or password.";
    if (code === "auth/email-already-in-use") return "That username is already taken.";
    if (code === "auth/weak-password") return `Password is too weak. Use at least ${MIN_ADMIN_PASSWORD} characters.`;
    if (code === "auth/requires-recent-login") return "For security, log out, log in again and try once more.";
    if (code === "auth/too-many-requests") return "Too many attempts. Wait a minute and try again.";
    return "Something went wrong. Please try again.";
}

async function runWrite(promise, successMsg) {
    try {
        await promise;
        if (successMsg) toast(successMsg, "", "success");
        return true;
    } catch (err) {
        console.error(err);
        toast("Couldn't complete that", friendlyError(err), "error");
        return false;
    }
}

function normalizeUsername(v) {
    return String(v || "").trim().toLowerCase();
}

function validUsername(u) {
    return u.length >= 3 && u.length <= 20 && USERNAME_RE.test(u);
}

// Aceita usuário ("maria") ou, para a conta antiga do dono, o email completo
function loginEmailFor(login) {
    const v = normalizeUsername(login);
    return v.includes("@") ? v : `${v}@${ADMIN_LOGIN_DOMAIN}`;
}

function adminDormOf(rec) {
    return rec && (rec.dorm === "boys" || rec.dorm === "girls") ? rec.dorm : "all";
}

// Poderes de admin nesta máquina/dormitório (líder só no dele)
function isAdminOf(dorm) {
    return state.isAdmin && (state.adminDorm === "all" || state.adminDorm === dorm);
}

function isFullAdmin() {
    return state.isAdmin && state.adminDorm === "all";
}

async function fetchAdminRecord(uid) {
    const snap = await adminsCol.doc(uid).get();
    return snap.exists ? (snap.data() || {}) : null;
}

function loadProfile() {
    try { return JSON.parse(store.get("laundryhub_profile", "{}")) || {}; } catch { return {}; }
}

function saveProfile(user, room) {
    store.set("laundryhub_profile", JSON.stringify({ user, room }));
}

/* ==========================================================================
   Autenticação e dados ao vivo
   ========================================================================== */
auth.onAuthStateChanged(async (user) => {
    if (!user) {
        state.user = null;
        state.isAdmin = false;
        try {
            await auth.signInAnonymously();
        } catch (err) {
            console.error("Anonymous sign-in failed:", err);
            state.error = err;
            refresh();
        }
        return;
    }

    state.user = user;
    state.isAdmin = false;
    state.adminDorm = "all";
    state.audit = [];
    state.auditLoaded = false;
    let mustChange = false;
    if (!user.isAnonymous) {
        try {
            const rec = await fetchAdminRecord(user.uid);
            mustChange = !!rec && rec.mustChangePassword === true;
            state.isAdmin = !!rec && !mustChange;
            state.adminDorm = adminDormOf(rec);
        } catch (err) {
            console.error("Admin check failed:", err);
        }
    }
    syncDormToRole();
    startListeners();
    refresh();
    ensurePushSubscription();
    // Admin novo que recarregou a página antes de trocar a senha provisória
    if (mustChange) openChangePassword();
});

function startListeners() {
    unsubscribers.forEach(unsub => unsub());
    unsubscribers = [];

    unsubscribers.push(machinesCol.onSnapshot({ includeMetadataChanges: true }, snap => {
        state.machines = snap.docs.map(parseMachine).sort((a, b) => a.id - b.id);
        state.fromCache = snap.metadata.fromCache;
        state.loaded = true;
        state.error = null;
        if (isFullAdmin()) { seedMissingMachines(snap); migrateAuditFields(snap); }
        refresh();
        handleDeepLink();
    }, handleListenError));

    unsubscribers.push(queueCol.onSnapshot(snap => {
        state.queue = snap.docs.map(doc => {
            const d = doc.data({ serverTimestamps: "estimate" });
            return {
                docId: doc.id,
                machineId: String(d.machineId),
                uid: d.uid,
                user: String(d.user || ""),
                room: String(d.room || ""),
                joinedAt: d.joinedAt ? d.joinedAt.toMillis() : Date.now()
            };
        });
        state.queueLoaded = true;
        refresh();
    }, handleListenError));

    state.auditLoaded = false; // a 1ª leitura de cada consulta não dispara alertas
    if (state.isAdmin) {
        // Líder só pode ler o próprio dormitório: a consulta tem que filtrar por dorm.
        // (Sem orderBy para não precisar de índice composto; são no máximo 7 dias.)
        const auditQuery = isFullAdmin()
            ? auditCol.orderBy("at", "desc").limit(500)
            : auditCol.where("dorm", "==", state.adminDorm);
        unsubscribers.push(auditQuery.onSnapshot(snap => {
            state.audit = snap.docs.map(parseEvent).sort((a, b) => b.at - a.at);
            cleanupOldAudit(snap);
            if (state.auditLoaded) notifyAdminOfFlags(snap);
            state.auditLoaded = true;
            refreshAuditSheet();
        }, err => console.warn("Audit log unavailable:", err)));
    }

    // Alguém chamou: "a máquina está livre, é a sua vez"
    if (state.user) {
        unsubscribers.push(nudgesCol.doc(state.user.uid).onSnapshot(doc => {
            const d = doc.exists ? doc.data({ serverTimestamps: "estimate" }) : null;
            const at = d && d.at ? d.at.toMillis() : 0;
            const seen = Number(store.get("laundryhub_nudge_seen", "0")) || 0;
            if (!d || at <= seen || Date.now() - at > 10 * 60000) return;
            store.set("laundryhub_nudge_seen", String(at));
            const m = findMachine(d.machineId);
            alertUser(`${m ? m.name : "A machine"} is free for you 🔔`, `${String(d.fromName || "Someone")} says it's your turn. Start it soon or you'll lose your spot.`, { personal: true, type: "info" });
        }, err => console.warn("Nudges unavailable:", err)));
    }

    unsubscribers.push(statsCol.onSnapshot(snap => {
        const stats = {};
        snap.docs.forEach(doc => { stats[doc.id] = doc.data(); });
        state.stats = stats;
        refresh();
    }, err => console.warn("Stats unavailable:", err)));
}

function handleListenError(err) {
    console.error("Listener error:", err);
    state.error = err;
    refresh();
}

function parseMachine(doc) {
    const d = doc.data({ serverTimestamps: "estimate" });
    return {
        id: Number(d.id),
        dorm: DORMS[d.dorm] ? d.dorm : "boys",
        name: String(d.name || ""),
        type: d.type === "dryer" ? "dryer" : "washer",
        status: d.status,
        user: String(d.user || ""),
        room: String(d.room || ""),
        ownerUid: d.ownerUid || null,
        startTime: d.startTime ? d.startTime.toMillis() : null,
        startTs: d.startTime || null, // Timestamp exato (as regras comparam com ele)
        durationMin: Number(d.durationMin) || 0,
        reported: !!d.reported,
        audited: typeof d.lastEvent === "string" && typeof d.queueCount === "number",
        turnSince: d.turnSince ? d.turnSince.toMillis() : null,
        turnKicked: !!d.turnKicked,
        note: String(d.note || ""),
        noteBy: String(d.noteBy || ""),
        noteAt: d.noteAt ? d.noteAt.toMillis() : null
    };
}

function seedMissingMachines(snap) {
    // Dados do cache podem estar incompletos: nunca criar máquinas a partir deles
    if (seeding || snap.metadata.fromCache || snap.metadata.hasPendingWrites) return;
    const existing = new Set(snap.docs.map(d => d.id));
    const missing = DEFAULT_MACHINES.filter(m => !existing.has(String(m.id)));
    if (!missing.length) return;
    seeding = true;
    // Transação: confere no servidor, uma a uma, e só cria as que de fato não existem
    db.runTransaction(async tx => {
        const refs = missing.map(m => machinesCol.doc(String(m.id)));
        const docs = await Promise.all(refs.map(r => tx.get(r)));
        let created = 0;
        docs.forEach((doc, i) => {
            if (!doc.exists) {
                tx.set(refs[i], { ...missing[i], status: "available", ...CLEARED_SESSION, queueCount: 0, lastEvent: "" });
                created++;
            }
        });
        return created;
    })
        .then(n => { if (n) toast(`Set up ${plural(n, "machine")}`, "", "success"); })
        .catch(err => { console.error(err); toast("Could not set up machines", "", "error"); })
        .finally(() => { seeding = false; });
}

// Ferramentas de admin para o console (máquinas de teste)
window.LaundryHub = {
    async seedTestMachines() {
        const batch = db.batch();
        TEST_MACHINES.forEach(m => batch.set(machinesCol.doc(String(m.id)), { ...m, status: "available", ...CLEARED_SESSION, queueCount: 0, lastEvent: "" }));
        await batch.commit();
        return "Test machines created. Open the app with ?test=1";
    },
    async removeTestMachines() {
        const batch = db.batch();
        TEST_MACHINES.forEach(m => batch.delete(machinesCol.doc(String(m.id))));
        const qs = await queueCol.get();
        qs.docs.filter(d => TEST_MACHINES.some(m => String(m.id) === String(d.data().machineId))).forEach(d => batch.delete(d.ref));
        await batch.commit();
        return "Test machines removed";
    }
};

function handleDeepLink() {
    if (!pendingDeepLink || !state.loaded) return;
    const m = findMachine(pendingDeepLink);
    if (!m && state.fromCache) return; // espera os dados do servidor antes de desistir
    pendingDeepLink = null;
    const clean = location.pathname + (testMode ? "?test=1" : "");
    history.replaceState(history.state, "", clean);
    if (!m) return;
    if (isVisibleDorm(m.dorm)) {
        setDorm(m.dorm);
        openMachineSheet(m.id);
    } else if (m.dorm !== "test" && !state.isAdmin) {
        // QR de uma máquina de outro dormitório (ou 1ª visita pelo QR)
        if (!homeDorm()) { chooseDorm(m.dorm, false); openMachineSheet(m.id); return; }
        confirmSheet({
            title: `${m.name} is in the ${dormLabel(m.dorm)}`,
            message: `Your dorm is set to the ${esc(dormLabel(state.dorm))}. Switch to the ${esc(dormLabel(m.dorm))}?`,
            confirmText: "Switch dorm"
        }).then(ok => { if (ok) { chooseDorm(m.dorm, false); openMachineSheet(m.id); } });
    }
}

/* ==========================================================================
   Auditoria: todo registro vai no MESMO lote da ação (as regras exigem)
   ========================================================================== */
const FLAG_LATE_MS = 10 * 60 * 1000;

function endAtOf(m) {
    if (m.status !== "in-use" || !m.startTs) return null;
    return new firebase.firestore.Timestamp(m.startTs.seconds + m.durationMin * 60, m.startTs.nanoseconds);
}

// Cria o registro no lote e devolve o id (que vai em machine.lastEvent)
function addEvent(batch, m, type, extra = {}) {
    const ref = auditCol.doc();
    const profile = loadProfile();
    const fallbackName = isAdminOf(m.dorm) ? "Admin" : "Unnamed student";
    batch.set(ref, {
        type,
        machineId: String(m.id),
        machineName: m.name,
        dorm: m.dorm,
        actorUid: state.user.uid,
        actorName: String(extra.actorName ?? (profile.user || fallbackName)).slice(0, 40),
        actorRoom: String(extra.actorRoom ?? (profile.room || "")).slice(0, 10),
        ownerUid: extra.ownerUid !== undefined ? extra.ownerUid : (m.ownerUid || null),
        ownerName: extra.ownerName !== undefined ? extra.ownerName : (m.user || ""),
        ownerRoom: extra.ownerRoom !== undefined ? extra.ownerRoom : (m.room || ""),
        endAt: extra.endAt !== undefined ? extra.endAt : endAtOf(m),
        durationMin: extra.durationMin ?? null,
        queueSize: queueFor(m.id).length,
        admin: isAdminOf(m.dorm),
        ...(extra.note !== undefined ? { note: String(extra.note).slice(0, NOTE_MAX) } : {}),
        at: serverTime()
    });
    return ref.id;
}

const incQueue = n => firebase.firestore.FieldValue.increment(n);

// Máquinas antigas: acerta o contador da fila e registra (só admin, só com dados do servidor)
let migrating = false;
function migrateAuditFields(snap) {
    if (migrating || snap.metadata.fromCache || snap.metadata.hasPendingWrites || !state.queueLoaded) return;
    // Só máquinas que ainda não têm os campos de auditoria (uma vez por máquina)
    const todo = state.machines.filter(m => !m.audited);
    if (!todo.length) return;
    migrating = true;
    const batch = db.batch();
    todo.forEach(m => {
        const id = addEvent(batch, m, "admin_setup", { ownerUid: m.ownerUid, ownerName: m.user, ownerRoom: m.room });
        batch.update(machinesCol.doc(String(m.id)), { queueCount: queueFor(m.id).length, lastEvent: id });
    });
    batch.commit()
        .then(() => console.info(`Audit set up on ${todo.length} machine(s)`))
        .catch(err => console.error("Audit migration failed:", err))
        .finally(() => { migrating = false; });
}

function parseEvent(doc) {
    const d = doc.data({ serverTimestamps: "estimate" });
    const at = d.at ? d.at.toMillis() : Date.now();
    const endAt = d.endAt ? d.endAt.toMillis() : null;
    const lateMs = endAt && (d.type === "pickup" || d.type === "emptied" || d.type === "report_overdue") ? at - endAt : 0;
    return {
        id: doc.id,
        type: String(d.type || ""),
        machineName: String(d.machineName || ""),
        dorm: d.dorm,
        actorUid: String(d.actorUid || ""),
        actorName: String(d.actorName || ""),
        actorRoom: String(d.actorRoom || ""),
        ownerUid: d.ownerUid || null,
        ownerName: String(d.ownerName || ""),
        ownerRoom: String(d.ownerRoom || ""),
        durationMin: d.durationMin,
        queueSize: Number(d.queueSize) || 0,
        admin: !!d.admin,
        note: String(d.note || ""),
        at,
        lateMs
    };
}

// Categorias que o admin precisa ver com destaque
function eventFlag(e) {
    if (e.type === "line_cut") return { cls: "cut", label: "Cut the line" };
    if (e.type === "report_overdue") return { cls: "late", label: "Forgotten clothes reported" };
    if ((e.type === "pickup" || e.type === "emptied") && e.lateMs > FLAG_LATE_MS) return { cls: "late", label: `Picked up ${Math.round(e.lateMs / 60000)} min late` };
    if (e.type === "report_broken") return { cls: "report", label: "Broken report" };
    if (e.type === "queue_expired") return { cls: "late", label: "Didn't show up (waitlist)" };
    return null;
}

const AUDIT_FILTERS = [
    { key: "all", label: "Everything" },
    { key: "flagged", label: "Needs attention" },
    { key: "cut", label: "Line cuts" },
    { key: "late", label: "Late pickups" },
    { key: "machines", label: "Machine use" },
    { key: "queue", label: "Waitlist" },
    { key: "admin", label: "Admin actions" }
];

function matchesFilter(e, f) {
    const flag = eventFlag(e);
    switch (f) {
        case "flagged": return needsAttention(e) && e.at > reviewedAt();
        case "cut": return e.type === "line_cut";
        case "late": return !!flag && flag.cls === "late";
        case "machines": return ["start", "line_cut", "pickup", "stop_early", "emptied", "report_broken", "report_overdue"].includes(e.type);
        case "queue": return e.type.startsWith("queue_") || e.type === "admin_queue_remove";
        case "admin": return e.admin;
        default: return true;
    }
}

// Criado só quando usado (DORM_TZ é definido mais abaixo no arquivo)
let fullDateFmtCache = null;
function fullDateFmt() {
    if (!fullDateFmtCache) fullDateFmtCache = new Intl.DateTimeFormat("en-US", { timeZone: DORM_TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    return fullDateFmtCache;
}

function who(name, room, uid) {
    const n = esc(name || "Unnamed");
    const r = room ? `, room ${esc(room)}` : "";
    return `<strong>${n}</strong>${r}`;
}

function eventSentence(e) {
    const m = `<strong>${esc(e.machineName)}</strong>`;
    const actor = who(e.actorName, e.actorRoom);
    const owner = who(e.ownerName, e.ownerRoom);
    const lateMin = Math.max(0, Math.round(e.lateMs / 60000));
    switch (e.type) {
        case "start": return `${actor} started ${m} for ${e.durationMin} min.`;
        case "line_cut": return `${actor} started ${m} while ${e.queueSize} ${e.queueSize === 1 ? "person was" : "people were"} waiting in line.`;
        case "pickup": return `${owner} picked up their laundry from ${m}, ${lateMin} min after it finished.`;
        case "stop_early": return `${owner} stopped ${m} before the cycle ended.`;
        case "emptied": return `${actor} emptied ${m}. The load belonged to ${owner} and sat ${lateMin} min after it finished.`;
        case "report_broken": return `${actor} reported ${m} as broken${e.ownerName ? `, ending ${owner}'s session` : ""}.`;
        case "report_overdue": return `${actor} reported forgotten clothes in ${m}. The load belongs to ${owner} and had been done for ${lateMin} min.`;
        case "queue_join": return `${actor} joined the ${m} waitlist.`;
        case "queue_leave": return `${actor} left the ${m} waitlist.`;
        case "queue_expired": return `${owner} lost their spot on the ${m} waitlist. It was free for 15 min and they didn't start it.`;
        case "note": return e.note ? `${actor} left a note on ${m}: “${esc(e.note)}”` : `${actor} removed the note on ${m}.`;
        case "admin_fix": return `Admin marked ${m} as fixed.`;
        case "admin_release": return `Admin force-released ${m}${e.ownerName ? `, ending ${owner}'s session` : ""}.`;
        case "admin_queue_remove": return `Admin removed someone from the ${m} waitlist.`;
        case "admin_setup": return `Admin turned on activity logging for ${m}.`;
        default: return `${actor} did "${esc(e.type)}" on ${m}.`;
    }
}

/* ---------- Revisado e limpeza automática ---------- */
const auditCutoff = () => Date.now() - AUDIT_KEEP_DAYS * 86400000;

// "Marcar como revisado": guardado neste celular, por admin
function reviewedKey() { return `laundryhub_audit_reviewed_${state.user ? state.user.uid : ""}`; }
function reviewedAt() { return Number(store.get(reviewedKey(), "0")) || 0; }

function needsAttention(e) {
    const flag = eventFlag(e);
    return !!flag && flag.cls !== "report" || e.type === "report_broken";
}

function visibleAudit() {
    const cutoff = auditCutoff();
    return state.audit.filter(e => e.at >= cutoff && isVisibleDorm(e.dorm));
}

function unreviewedFlags() {
    const seen = reviewedAt();
    return visibleAudit().filter(e => e.at > seen && needsAttention(e));
}

function markAuditReviewed() {
    store.set(reviewedKey(), String(Date.now()));
    if (state.auditFilter === "flagged") state.auditFilter = "all";
    refreshAuditSheet();
    toast("All caught up", "Those alerts are marked as reviewed.", "success");
}

// Apaga registros com mais de 7 dias (as regras só deixam apagar esses).
// Uma vez por sessão; o dono busca no banco todo, o líder só no dormitório dele.
let auditCleanupDone = false;
async function cleanupOldAudit(snap) {
    if (auditCleanupDone || snap.metadata.fromCache || !state.isAdmin) return;
    auditCleanupDone = true;
    // Margem de 1 h para relógio de celular adiantado
    const cutoff = firebase.firestore.Timestamp.fromMillis(auditCutoff() - 3600000);
    try {
        const old = isFullAdmin()
            ? (await auditCol.where("at", "<", cutoff).limit(400).get()).docs
            : snap.docs.filter(d => { const at = d.get("at"); return at && at.toMillis() < cutoff.toMillis(); }).slice(0, 400);
        if (!old.length) return;
        const batch = db.batch();
        old.forEach(d => batch.delete(d.ref));
        await batch.commit();
        console.info(`Activity log: removed ${old.length} entries older than ${AUDIT_KEEP_DAYS} days`);
        if (old.length === 400) auditCleanupDone = false; // ainda tem mais: continua na próxima atualização
    } catch (err) {
        console.warn("Activity log cleanup failed:", err);
    }
}

function auditSheetHTML() {
    const list = visibleAudit().filter(e => matchesFilter(e, state.auditFilter));
    const seen = reviewedAt();
    const pending = unreviewedFlags().length;
    const rows = list.length ? list.map(e => {
        const flag = eventFlag(e);
        const account = e.actorUid ? `account ${esc(e.actorUid.slice(0, 6))}` : "";
        const reviewed = flag && e.at <= seen;
        return `
            <li class="audit-row${flag ? ` flag-${flag.cls}` : ""}${reviewed ? " reviewed" : ""}">
                ${flag ? `<span class="audit-flag">${esc(flag.label)}</span>` : ""}
                <p>${eventSentence(e)}</p>
                <p class="audit-meta">${esc(fullDateFmt().format(new Date(e.at)))}, ${esc(dormLabel(e.dorm))}${account ? `, ${account}` : ""}</p>
            </li>`;
    }).join("") : `<li class="queue-empty">${state.auditFilter === "flagged" ? "Nothing new needs attention." : "Nothing here yet."}</li>`;

    const scope = state.adminDorm === "all" ? "" : ` in the ${esc(dormLabel(state.adminDorm))}`;
    return `
        <h2 id="sheet-title">📒 Activity log</h2>
        <p class="sheet-sub">Every action${scope} from the last ${AUDIT_KEEP_DAYS} days, recorded by the server. Nobody can edit entries; older ones are deleted automatically. Names are what students typed; the account code identifies the phone.</p>
        ${pending ? `<div class="notice warn audit-pending"><span>⚠️</span><span><strong>${pending} new ${pending === 1 ? "alert" : "alerts"}</strong> since you last checked.</span><button class="btn btn-secondary btn-sm" data-action="audit-reviewed">Mark all as reviewed</button></div>` : ""}
        <div class="audit-filters" role="group" aria-label="Filter activity">
            ${AUDIT_FILTERS.map(f => `<button class="chip" data-action="audit-filter" data-filter="${f.key}" aria-pressed="${f.key === state.auditFilter}">${esc(f.label)}</button>`).join("")}
        </div>
        <ol class="audit-list">${rows}</ol>
        <div class="btn-stack"><button class="btn btn-ghost" data-action="open-menu">Back</button></div>`;
}

function openAuditSheet() {
    openSheet(auditSheetHTML(), { mode: "audit" });
}

function refreshAuditSheet() {
    if (!sheet.open || sheet.mode !== "audit") return;
    const el = $("#sheet");
    const scroll = el.scrollTop;
    $("#sheet-body").innerHTML = auditSheetHTML();
    el.scrollTop = scroll;
}

// Avisa o admin na hora quando algo grave acontece
function notifyAdminOfFlags(snap) {
    snap.docChanges().forEach(ch => {
        if (ch.type !== "added" || ch.doc.metadata.hasPendingWrites) return;
        const e = parseEvent(ch.doc);
        const flag = eventFlag(e);
        if (!flag || flag.cls === "report" && e.type !== "report_broken") return;
        const text = eventSentence(e).replace(/<[^>]+>/g, "");
        alertUser(`⚠️ ${flag.label}`, text, { personal: true, type: "warn" });
    });
}

/* ==========================================================================
   Renderização (atualiza só o que mudou)
   ========================================================================== */
function sigOf(m, now) {
    const v = viewOf(m, now);
    const q = queueFor(m.id).map(e => `${e.docId}:${e.user}:${e.room}`).join("|");
    const overdue = v.visual === "done" && v.overdue >= OVERDUE_MS;
    const t = turnOf(m, now);
    const turn = t ? `${m.turnSince}:${t.open ? "open" : t.expired ? "exp" : "turn"}` : "";
    return [v.visual, m.user, m.room, isMine(m), m.reported, overdue, q, state.isAdmin, state.user && state.user.uid,
        m.note, m.noteBy, m.noteAt, turn].join("§");
}

function refresh() {
    const now = Date.now();
    renderConnection();
    renderDormSwitch();
    renderSummary(now);
    renderMyLaundry(now);
    renderMachines(now);
    renderBusy(now);
    refreshSheet(now);
    updateTimers(now);
    if (state.loaded && state.queueLoaded) { checkMachineEvents(now); maybeExpireTurns(now); }
}

function renderConnection() {
    const el = $("#conn-status");
    let text, cls;
    if (state.error && !state.loaded) { text = "Connection problem"; cls = "bad"; }
    else if (!state.loaded) { text = "Connecting…"; cls = ""; }
    else if (!navigator.onLine || state.fromCache) { text = "Offline, showing last known status"; cls = "warn"; }
    else { text = "Live"; cls = "ok"; }
    if (state.isAdmin) text += state.adminDorm === "all" ? ", admin mode" : `, ${dormLabel(state.adminDorm)} admin`;
    const key = text + cls;
    if (el.dataset.key === key) return;
    el.dataset.key = key;
    el.className = "conn " + cls;
    $(".conn-text", el).textContent = text;
}

function renderDormSwitch() {
    const el = $("#dorm-switch");
    const dorms = Object.keys(DORMS).filter(isVisibleDorm);
    const key = dorms.join(",") + "|" + state.dorm;
    if (el.dataset.key === key) return;
    el.dataset.key = key;
    // Um dormitório só: mostra o nome dele, sem abas
    if (dorms.length <= 1) {
        el.classList.add("single");
        el.setAttribute("role", "presentation");
        el.innerHTML = `<span class="dorm-single">${DORMS[state.dorm].icon} ${esc(dormLabel(state.dorm))}</span>`;
        return;
    }
    el.classList.remove("single");
    el.setAttribute("role", "tablist");
    el.innerHTML = dorms.map(d => `
        <button role="tab" aria-selected="${d === state.dorm}" data-action="switch-dorm" data-dorm="${d}">
            ${DORMS[d].icon} ${esc(DORMS[d].label)}
        </button>`).join("");
}

function machinesInDorm() {
    return state.machines.filter(m => m.dorm === state.dorm);
}

function plural(n, word) {
    return `${n} ${word}${n === 1 ? "" : "s"}`;
}

// Hora em que a próxima máquina de um tipo deve ficar livre
function nextFreeAt(list, now) {
    const ends = list.map(m => viewOf(m, now)).filter(isRunning).map(v => v.end);
    return ends.length ? Math.min(...ends) : null;
}

function renderSummary(now) {
    const el = $("#summary");
    if (!state.loaded) { el.innerHTML = ""; el.dataset.key = ""; return; }
    const visible = machinesInDorm();
    if (!visible.length) { el.innerHTML = ""; el.dataset.key = ""; return; }

    const washers = visible.filter(m => m.type === "washer");
    const dryers = visible.filter(m => m.type === "dryer");
    const freeW = washers.filter(m => viewOf(m, now).visual === "free").length;
    const freeD = dryers.filter(m => viewOf(m, now).visual === "free").length;

    let headline;
    if (freeW && freeD) headline = `${plural(freeW, "washer")} and ${plural(freeD, "dryer")} free`;
    else if (freeW) headline = `${plural(freeW, "washer")} free, no dryers`;
    else if (freeD) headline = `${plural(freeD, "dryer")} free, no washers`;
    else headline = "Every machine is busy";

    const hints = [];
    if (!freeW && washers.length) { const t = nextFreeAt(washers, now); if (t) hints.push(`next washer around ${fmtClock(t)}`); }
    if (!freeD && dryers.length) { const t = nextFreeAt(dryers, now); if (t) hints.push(`next dryer around ${fmtClock(t)}`); }
    const sub = hints.length ? hints.join(", ").replace(/^./, c => c.toUpperCase()) + "." : (freeW + freeD ? "Tap a machine to start it." : "");

    const key = headline + "|" + sub + "|" + (freeW + freeD ? "ok" : "busy");
    if (el.dataset.key === key) return;
    el.dataset.key = key;
    el.className = "summary" + (freeW + freeD ? "" : " is-busy");
    el.innerHTML = `<p class="headline">${esc(headline)}</p>${sub ? `<p class="headline-sub">${esc(sub)}</p>` : ""}`;
}

let myLaundrySig = null;
function renderMyLaundry(now) {
    const el = $("#my-laundry");
    if (!state.loaded || !state.user) { if (el.innerHTML) el.innerHTML = ""; myLaundrySig = null; return; }

    const mine = state.machines.filter(m => isMine(m) && isVisibleDorm(m.dorm));
    const myQueue = state.queue
        .filter(e => e.uid === state.user.uid)
        .map(e => {
            const m = findMachine(e.machineId);
            return m && isVisibleDorm(m.dorm) ? { e, m, pos: queueFor(m.id).findIndex(x => x.docId === e.docId) } : null;
        })
        .filter(Boolean);

    const sig = mine.map(m => sigOf(m, now)).join("#") + "##" +
        myQueue.map(x => `${x.e.docId}:${x.pos}:${viewOf(x.m, now).visual}`).join("#");
    if (sig === myLaundrySig) return;
    myLaundrySig = sig;

    if (!mine.length && !myQueue.length) { el.innerHTML = ""; return; }

    el.innerHTML = `
        <h2 class="section-title">My laundry</h2>
        <div class="my-list">
            ${mine.map(m => myMachineCard(m, now)).join("")}
            ${myQueue.map(x => myQueueCard(x, now)).join("")}
        </div>`;
}

function myMachineCard(m, now) {
    const v = viewOf(m, now);
    const id = Number(m.id);
    const timer = v.visual === "done"
        ? `<span class="my-time"><span class="led led-done">DONE</span><small>for <span data-timer="${id}" data-kind="over"></span></small></span>`
        : `<span class="my-time"><span class="led led-${v.visual}" data-timer="${id}" data-kind="left"></span><small>ends ${fmtClock(v.end)}</small></span>`;
    const sub = v.visual === "done" ? "Your load is ready — please pick it up!" : `${v.label} in ${esc(dormLabel(m.dorm))}`;
    return `
        <button class="my-card type-${m.type} is-${v.visual}" data-action="open-machine" data-id="${id}">
            <span class="mini-art tile-art-wrap is-${v.visual} type-${m.type}">${machineArt(m, "my")}</span>
            <span class="my-text">
                <span class="my-title">${esc(m.name)}</span>
                <span class="my-sub">${sub}</span>
            </span>
            ${timer}
        </button>`;
}

function myQueueCard({ e, m, pos }, now) {
    const v = viewOf(m, now);
    const id = Number(m.id);
    const yourTurn = pos === 0 && v.visual === "free";
    const sub = yourTurn
        ? "It's your turn — it's free now!"
        : `You're #${pos + 1} in line`;
    const right = yourTurn
        ? `<span class="my-time"><span class="led led-free">GO</span></span>`
        : `<span class="my-time"><span class="led led-wait" data-timer="${id}" data-kind="eta-clock" data-pos="${pos}"></span><small>your turn, roughly</small></span>`;
    return `
        <button class="my-card type-${m.type} ${yourTurn ? "is-turn" : ""}" data-action="open-machine" data-id="${id}">
            <span class="mini-art tile-art-wrap is-${v.visual} type-${m.type}">${machineArt(m, "myq")}</span>
            <span class="my-text">
                <span class="my-title">${esc(m.name)} waitlist</span>
                <span class="my-sub">${sub}</span>
            </span>
            ${right}
        </button>`;
}

let gridKey = "";
const tileSigs = new Map();
let roomBooted = false;

const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true });

// Junta Secadora N em cima da Lavadora N, como no cômodo de verdade
function pairStacks(list) {
    const washers = list.filter(m => m.type === "washer").sort(byName);
    const dryers = list.filter(m => m.type === "dryer").sort(byName);
    const n = Math.max(washers.length, dryers.length);
    return Array.from({ length: n }, (_, i) => ({ top: dryers[i] || null, bottom: washers[i] || null }));
}

function renderMachines(now) {
    const container = $("#machines");

    if (!state.loaded) {
        gridKey = "";
        if (state.error) {
            container.innerHTML = connectionErrorHTML();
        } else if (!container.querySelector(".room-skeleton")) {
            container.innerHTML = `<div class="room room-skeleton" aria-hidden="true"><div class="room-wall" style="--stacks:2">
                ${'<div class="stack"><div class="unit-ghost"></div><div class="unit-ghost"></div></div>'.repeat(2)}
            </div><div class="room-floor"></div></div>`;
        }
        return;
    }

    const visible = machinesInDorm();
    if (!visible.length) {
        gridKey = "";
        container.innerHTML = `<div class="empty-state"><strong>No machines here yet</strong>An admin needs to log in once to set them up.</div>`;
        return;
    }

    const key = state.dorm + "|" + visible.map(m => m.id).join(",");
    if (key !== gridKey) {
        gridKey = key;
        tileSigs.clear();
        const stacks = pairStacks(visible);
        const slot = m => m
            ? `<div class="tile-slot" data-slot="${Number(m.id)}"></div>`
            : `<div class="unit-empty" aria-hidden="true"></div>`;
        const boot = !roomBooted && !matchMedia("(prefers-reduced-motion: reduce)").matches;
        container.innerHTML = `
            <section class="room${boot ? " boot" : ""}" aria-label="Laundry room, ${esc(dormLabel(state.dorm))}">
                <div class="room-wall" style="--stacks:${stacks.length}">
                    ${stacks.map(st => `<div class="stack">${slot(st.top)}${slot(st.bottom)}</div>`).join("")}
                </div>
                <div class="room-floor" aria-hidden="true"></div>
            </section>`;
        if (boot) {
            roomBooted = true;
            setTimeout(() => { const r = container.querySelector(".room.boot"); if (r) r.classList.remove("boot"); }, 1100);
        }
    }

    visible.forEach(m => {
        const sig = sigOf(m, now);
        if (tileSigs.get(m.id) === sig) return;
        const slot = container.querySelector(`[data-slot="${Number(m.id)}"]`);
        if (slot) {
            slot.innerHTML = tileHTML(m, now);
            tileSigs.set(m.id, sig);
        }
    });
}

function connectionErrorHTML() {
    const code = state.error && state.error.code;
    const msg = code === "auth/operation-not-allowed" || code === "auth/admin-restricted-operation"
        ? "Sign-in is not enabled in Firebase."
        : "Check your internet connection and reload the page.";
    return `<div class="empty-state error"><strong>Couldn't connect to LaundryHub</strong>${esc(msg)}
        <div style="margin-top:14px"><button class="btn btn-secondary btn-sm" data-action="reload">Reload</button></div></div>`;
}

function tileHTML(m, now) {
    const v = viewOf(m, now);
    const id = Number(m.id);
    const q = queueFor(m.id);
    const mine = isMine(m);
    const myPos = myQueueIndex(m.id);

    const t = turnOf(m, now);
    let led, foot;
    if (v.visual === "free") {
        led = "FREE";
        foot = q.length ? (t && t.open ? "Open to anyone" : `Next: ${esc(q[0].user)}`) : "Tap to start";
    } else if (isRunning(v)) {
        led = `<span data-timer="${id}" data-kind="left"></span>`;
        foot = mine ? "Yours" : esc(m.user);
    } else if (v.visual === "done") {
        led = "DONE";
        foot = mine ? "Yours is ready" : `Waiting <span data-timer="${id}" data-kind="over"></span>`;
    } else {
        led = "ERR";
        foot = "Out of order";
    }

    // Linha sempre presente para as torres ficarem alinhadas
    const queueLine = `<span class="unit-queue${myPos >= 0 ? " me" : ""}">${q.length
        ? (myPos >= 0 ? `You're #${myPos + 1} of ${q.length}` : `${q.length} waiting`)
        : "&nbsp;"}</span>`;

    const aria = `${m.name}, ${v.label}${mine ? ", yours" : ""}${q.length ? `, ${q.length} waiting` : ""}${m.note ? ", has a note" : ""}`;

    return `
        <button class="unit type-${m.type} is-${v.visual}${mine ? " is-mine" : ""}" data-action="open-machine" data-id="${id}" aria-label="${esc(aria)}">
            <span class="unit-panel">
                <span class="unit-name">${m.note ? `<span class="unit-note" aria-hidden="true">📝</span>` : ""}${esc(m.name)}</span>
                <span class="led led-${v.visual}">${led}</span>
            </span>
            <span class="unit-door">${machineArt(m, "u", "door")}</span>
            <span class="unit-foot">${foot}</span>
            ${queueLine}
        </button>`;
}

// Atualiza todos os relógios e anéis de progresso sem redesenhar nada
function updateTimers(now) {
    $$("[data-timer]").forEach(el => {
        const m = findMachine(el.dataset.timer);
        if (!m) return;
        const v = viewOf(m, now);
        let text = "";
        switch (el.dataset.kind) {
            case "left": text = isRunning(v) ? fmtDuration(v.remaining) : "00:00"; break;
            case "over": text = v.visual === "done" ? fmtDuration(v.overdue) : ""; break;
            case "end": text = v.end ? fmtClock(v.end) : ""; break;
            case "turn-left": {
                const t = turnOf(m, now);
                text = t ? fmtDuration(t.left) : "";
                break;
            }
            case "eta-clock": {
                const eta = etaFor(m, Number(el.dataset.pos) || 0, now);
                text = eta === null ? "?" : fmtClock(eta);
                break;
            }
            case "eta-rel": {
                const eta = etaFor(m, Number(el.dataset.pos) || 0, now);
                text = eta === null ? "unknown" : (eta - now <= 60000 ? "now" : `in ~${fmtRelativeMin(eta - now)}`);
                break;
            }
        }
        if (el.textContent !== text) el.textContent = text;
    });

    $$(".m-progress[data-ring]").forEach(el => {
        const m = findMachine(el.dataset.ring);
        if (!m) return;
        const v = viewOf(m, now);
        const p = v.progress || 0;
        el.setAttribute("stroke-dashoffset", (RING_LEN * (1 - p)).toFixed(2));
    });
}

/* ==========================================================================
   Ilustração da máquina (SVG animado via CSS)
   ========================================================================== */
function machineArt(m, suffix, variant = "full") {
    const uid = `${Number(m.id)}-${suffix}`;
    const isDryer = m.type === "dryer";
    const shirt = (cls, t) => `<path class="cloth ${cls}" transform="${t}" d="${SHIRT_PATH}"/>`;
    const full = variant !== "door";
    return `
<svg class="art${full ? "" : " art-door"}" viewBox="${full ? "0 -18 120 158" : "16 40 88 88"}" aria-hidden="true" focusable="false">
  <defs>
    <clipPath id="clip-${uid}"><circle cx="60" cy="84" r="30"/></clipPath>
    ${isDryer ? `<radialGradient id="glow-${uid}"><stop offset="0" stop-color="#fdba74" stop-opacity=".95"/><stop offset="1" stop-color="#f97316" stop-opacity="0"/></radialGradient>` : ""}
  </defs>
  ${isDryer && full ? `<g class="wisps"><path class="wisp w1" d="M40 -2 q-5 -6 0 -12"/><path class="wisp w2" d="M60 -2 q-5 -6 0 -12"/><path class="wisp w3" d="M80 -2 q-5 -6 0 -12"/></g>` : ""}
  <g class="m-shake">
    ${full ? `<rect class="m-body" x="10" y="4" width="100" height="132" rx="14"/>
    <path class="m-panel" d="M11 30 V18 a13 13 0 0 1 13 -13 h72 a13 13 0 0 1 13 13 V30 Z"/>
    <circle class="m-knob" cx="26" cy="17" r="6"/>
    <path class="m-knob-mark" d="M26 17 L26 12.5"/>
    <rect class="m-display" x="40" y="12" width="32" height="10" rx="3"/>
    <rect class="m-display-bar" x="43" y="15.5" width="16" height="3" rx="1.5"/>
    <circle class="m-led l1" cx="86" cy="17" r="3"/>
    <circle class="m-led l2" cx="97" cy="17" r="3"/>` : ""}
    <circle class="m-door" cx="60" cy="84" r="40"/>
    <circle class="m-progress" data-ring="${Number(m.id)}" cx="60" cy="84" r="40"
            stroke-dasharray="${RING_LEN.toFixed(2)}" stroke-dashoffset="${RING_LEN.toFixed(2)}" transform="rotate(-90 60 84)"/>
    <circle class="m-glass" cx="60" cy="84" r="30"/>
    <g clip-path="url(#clip-${uid})">
      ${isDryer
        ? `<circle class="glow" cx="60" cy="90" r="36" fill="url(#glow-${uid})"/>`
        : `<g class="m-water"><path d="M-60 92 q15 -6 30 0 t30 0 t30 0 t30 0 t30 0 t30 0 t30 0 t30 0 V130 H-60 Z"/></g>`}
      <g class="drum">
        ${shirt("k1", "translate(50 78) rotate(18)")}
        ${shirt("k2", "translate(71 92) rotate(-28)")}
        ${shirt("k3", "translate(54 99) rotate(70) scale(.8)")}
        <ellipse class="cloth k4" cx="72" cy="73" rx="6" ry="3.5" transform="rotate(35 72 73)"/>
      </g>
      ${isDryer ? "" : `<g class="bubbles"><circle class="bubble b1" cx="44" cy="106" r="3"/><circle class="bubble b2" cx="62" cy="110" r="2"/><circle class="bubble b3" cx="76" cy="104" r="2.6"/><circle class="bubble b4" cx="54" cy="112" r="1.8"/></g>`}
    </g>
    <path class="m-shine" d="M41 71 a22 22 0 0 1 14 -12"/>
    ${full ? `<rect class="m-foot" x="22" y="135" width="14" height="4" rx="2"/>
    <rect class="m-foot" x="84" y="135" width="14" height="4" rx="2"/>` : ""}
  </g>
  ${full ? `<g class="m-badge-done"><circle cx="100" cy="4" r="13"/><path d="M94 4 l4 4 l8 -8"/></g>` : ""}
  <g class="m-tape"><g transform="rotate(-18 60 84)"><rect x="-12" y="75" width="144" height="18"/><text x="60" y="88" text-anchor="middle">OUT OF ORDER</text></g></g>
</svg>`;
}

/* ==========================================================================
   Painel inferior (bottom sheet)
   ========================================================================== */
const sheet = { open: false, mode: null, machineId: null, sig: null, onClose: null, returnFocus: null };

function openSheet(html, { mode = "static", machineId = null, onClose = null } = {}) {
    const el = $("#sheet");
    const body = $("#sheet-body");
    const wasOpen = sheet.open;

    // Fechar um painel anterior (sem ação) conta como "cancelar"
    if (wasOpen && sheet.onClose) { const prev = sheet.onClose; sheet.onClose = null; prev(); }

    body.innerHTML = html;
    sheet.mode = mode;
    sheet.machineId = machineId;
    sheet.onClose = onClose;
    sheet.sig = null;

    if (!wasOpen) {
        sheet.returnFocus = document.activeElement;
        if (!(history.state && history.state.sheet)) history.pushState({ sheet: true }, "");
    }
    sheet.open = true;
    el.scrollTop = 0;
    el.classList.add("open");
    el.setAttribute("aria-hidden", "false");
    $("#sheet-backdrop").classList.add("open");
    document.body.classList.add("sheet-open");

    const focusTarget = body.querySelector("[autofocus]") || el;
    requestAnimationFrame(() => focusTarget.focus({ preventScroll: true }));
}

function closeSheet() {
    if (!sheet.open) return;
    const el = $("#sheet");
    sheet.open = false;
    el.classList.remove("open");
    el.setAttribute("aria-hidden", "true");
    $("#sheet-backdrop").classList.remove("open");
    document.body.classList.remove("sheet-open");
    const cb = sheet.onClose;
    sheet.onClose = null;
    sheet.mode = null;
    sheet.machineId = null;
    if (cb) cb();
    if (sheet.returnFocus && document.contains(sheet.returnFocus)) sheet.returnFocus.focus({ preventScroll: true });
}

// Botão "voltar" do celular fecha o painel em vez de sair do app
window.addEventListener("popstate", () => { if (sheet.open) closeSheet(); });

document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && sheet.open) closeSheet();
});

function refreshSheet(now) {
    if (!sheet.open) return;
    if (sheet.mode === "dryers") {
        const sig = dryersIn(sheet.dorm).map(d => sigOf(d, now)).join("#");
        if (sig === sheet.sig) return;
        sheet.sig = sig;
        $("#sheet-body").innerHTML = dryerPickerHTML(sheet.dorm, now);
        updateTimers(now);
        return;
    }
    if (sheet.mode !== "machine") return;
    const m = findMachine(sheet.machineId);
    if (!m) { closeSheet(); return; }
    const sig = sigOf(m, now);
    if (sig === sheet.sig) return;
    sheet.sig = sig;
    const el = $("#sheet");
    const scroll = el.scrollTop;
    $("#sheet-body").innerHTML = machineSheetHTML(m, now);
    el.scrollTop = scroll;
    updateTimers(now);
}

// Confirmação dentro do app (no lugar do confirm() do navegador)
let confirmResolver = null;
function confirmSheet({ title, message = "", confirmText = "Confirm", tone = "primary", cancelText = "Cancel" }) {
    return new Promise(resolve => {
        confirmResolver = resolve;
        openSheet(`
            <h2 id="sheet-title">${esc(title)}</h2>
            ${message ? `<p class="sheet-sub">${message}</p>` : ""}
            <div class="btn-stack">
                <button class="btn btn-${tone}" data-action="confirm-yes" autofocus>${esc(confirmText)}</button>
                <button class="btn btn-ghost" data-action="confirm-no">${esc(cancelText)}</button>
            </div>`, {
            mode: "confirm",
            onClose: () => { if (confirmResolver === resolve) { confirmResolver = null; resolve(false); } }
        });
    });
}

/* ==========================================================================
   Painel da máquina
   ========================================================================== */
function openMachineSheet(id) {
    const m = findMachine(id);
    if (!m) return;
    const now = Date.now();
    openSheet(machineSheetHTML(m, now), { mode: "machine", machineId: m.id });
    sheet.sig = sigOf(m, now);
    updateTimers(now);
}

function machineSheetHTML(m, now) {
    const v = viewOf(m, now);
    const id = Number(m.id);
    const q = queueFor(m.id);
    const mine = isMine(m);
    const myPos = myQueueIndex(m.id);
    const t = turnOf(m, now);

    // Cabeçalho
    let headDetail = "";
    if (v.visual === "free") {
        headDetail = !q.length
            ? `<p class="head-who">Ready to use</p>`
            : t && t.open
                ? `<p class="head-who"><strong>Open to anyone.</strong> ${esc(q[0].user)} didn't start it within 15 min.</p>`
                : `<p class="head-who">Next in line: <strong>${esc(q[0].user)}</strong>, room ${esc(q[0].room)}${t ? `<br>Has <span data-timer="${id}" data-kind="turn-left"></span> left to start it` : ""}</p>`;
    } else if (isRunning(v)) {
        headDetail = `
            <p class="big-timer"><span data-timer="${id}" data-kind="left"></span> <small>left</small></p>
            <p class="head-who">${mine ? "<strong>Your load</strong>" : `<strong>${esc(m.user)}</strong>, room ${esc(m.room)}`}<br>Ends at ${fmtClock(v.end)}</p>`;
    } else if (v.visual === "done") {
        headDetail = `
            <p class="big-timer">+<span data-timer="${id}" data-kind="over"></span> <small>since done</small></p>
            <p class="head-who">${mine ? "<strong>Your load is ready!</strong>" : `<strong>${esc(m.user)}</strong>, room ${esc(m.room)}`}</p>`;
    } else {
        headDetail = `<p class="head-who">Please don't use this machine until it's fixed.</p>`;
    }

    const head = `
        <div class="machine-head type-${m.type} is-${v.visual}">
            <div class="sheet-art">${machineArt(m, "s")}</div>
            <div class="head-text">
                <p class="eyebrow">${typeLabel(m)} in ${esc(dormLabel(m.dorm))}</p>
                <h2 id="sheet-title">${esc(m.name)}</h2>
                <p class="status-line"><span class="dot"></span>${v.label}</p>
                ${headDetail}
            </div>
        </div>`;

    // Ações principais
    let actions = "";
    if (v.visual === "free") {
        const open = !!(t && t.open);
        const someoneElseFirst = q.length && myPos !== 0 && !open;
        const canNudge = someoneElseFirst && t && !t.expired && !!state.user;
        let myTurn = "";
        if (myPos === 0) {
            myTurn = !t
                ? `<div class="notice success">🎉 <span>It's your turn! Start your load now.</span></div>`
                : open
                    ? `<div class="notice warn">⏱️ <span>Your 15 minutes are up, so anyone can use it now. Start it quickly if you're here!</span></div>`
                    : `<div class="notice success">🎉 <span>It's your turn! Start within <strong><span data-timer="${id}" data-kind="turn-left"></span></strong> or you'll lose your spot.</span></div>`;
        }
        actions = `
            ${someoneElseFirst ? `<div class="notice info">⚡ <span><strong>${esc(q[0].user)}</strong> is next in line. Please let them go first if they're here.${t ? " If they don't start it within 15 minutes, it opens to anyone." : ""}</span></div>` : ""}
            ${open && myPos !== 0 ? `<div class="notice success">⏱️ <span>It's been free for 15+ minutes, so anyone can use it now.</span></div>` : ""}
            ${myTurn}
            <div class="btn-stack">
                <button class="btn btn-primary" data-action="start-form" data-id="${id}">Start ${m.type === "dryer" ? "drying" : "washing"}</button>
                ${canNudge ? `<button class="btn btn-secondary" data-action="nudge" data-id="${id}">🔔 Let ${esc(q[0].user)} know it's free</button>` : ""}
            </div>`;
    } else if (isRunning(v)) {
        actions = mine
            ? `<div class="btn-stack"><button class="btn btn-danger-soft" data-action="release" data-id="${id}">Stop early & release</button></div>`
            : `<div class="notice">🔒 <span>Only the person who started this cycle (on their phone) can stop it early.</span></div>`;
    } else if (v.visual === "done") {
        const overdue = v.overdue >= OVERDUE_MS && q.length > 0;
        actions = `
            <div class="btn-stack">
                <button class="btn btn-done" data-action="release" data-id="${id}">${mine ? "I picked up my laundry" : "Mark as emptied"}</button>
                ${overdue && !m.reported && !mine ? `<button class="btn btn-danger-soft" data-action="report-overdue" data-id="${id}">🚨 Report forgotten clothes (10+ min)</button>` : ""}
            </div>
            ${overdue && m.reported ? `<div class="notice danger">⚠️ <span>Reported as forgotten — Room ${esc(m.room)}.</span></div>` : ""}`;
    } else {
        actions = isAdminOf(m.dorm)
            ? `<div class="btn-stack"><button class="btn btn-success" data-action="admin-fix" data-id="${id}">Admin: mark as fixed</button></div>`
            : `<div class="notice danger">🛠️ <span>Reported out of order. An admin will mark it as fixed.</span></div>`;
    }

    // Fila
    let queueHTML = "";
    if (v.visual !== "broken") {
        const items = q.map((p, i) => {
            const isMe = state.user && p.uid === state.user.uid;
            const canRemove = (isMe || isAdminOf(m.dorm)) && /^[A-Za-z0-9_]+$/.test(p.docId);
            return `
                <li class="${isMe ? "me" : ""}">
                    <span class="q-pos">${i + 1}</span>
                    <span class="q-text">
                        <strong>${esc(p.user)}${isMe ? " (you)" : ""}</strong>
                        <small>Room ${esc(p.room)}, turn <span data-timer="${id}" data-kind="eta-rel" data-pos="${i}"></span></small>
                    </span>
                    ${canRemove ? `<button class="btn btn-secondary btn-sm" data-action="leave-queue" data-doc="${p.docId}">${isMe ? "Leave" : "Remove"}</button>` : ""}
                </li>`;
        }).join("");

        const joinBtn = myPos >= 0
            ? ""
            : `<button class="btn btn-secondary btn-sm" data-action="join-form" data-id="${id}">+ Join</button>`;

        queueHTML = `
            <div class="sheet-section">
                <div class="queue-head"><h3>Waitlist <span>(${q.length})</span></h3>${joinBtn}</div>
                ${q.length ? `<ol class="queue-list">${items}</ol>` : `<p class="queue-empty">No one waiting. Join to get an alert when it's your turn.</p>`}
            </div>`;
    }

    // Links secundários
    const links = [];
    const canReportBroken = m.status === "available" || v.visual === "done" || mine;
    if (!m.note) links.push(`<button class="link-btn" data-action="note-form" data-id="${id}">📝 Add a note</button>`);
    if (canReportBroken && v.visual !== "broken") links.push(`<button class="link-btn" data-action="report-broken" data-id="${id}">Report broken</button>`);
    if (isAdminOf(m.dorm) && m.status === "in-use") links.push(`<button class="link-btn" data-action="admin-release" data-id="${id}">Admin: force release</button>`);
    const linksHTML = links.length ? `<div class="link-row">${links.join("")}</div>` : "";

    const noteHTML = m.note ? `
        <div class="machine-note">
            <span class="mn-icon" aria-hidden="true">📝</span>
            <div class="mn-text">
                <p>${esc(m.note)}</p>
                <small>${esc(m.noteBy || "Someone")}${m.noteAt ? `, ${esc(fullDateFmt().format(new Date(m.noteAt)))}` : ""}</small>
            </div>
            <button class="btn btn-secondary btn-sm" data-action="note-form" data-id="${id}">Edit</button>
        </div>` : "";

    // Nota e links logo abaixo das ações, para não precisar rolar no celular
    return head + actions + noteHTML + linksHTML + queueHTML;
}

/* ==========================================================================
   Horários de pico
   ========================================================================== */
const DAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAY_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// Fuso do dormitório: gravação e leitura usam o mesmo relógio, seja qual for o fuso do celular
const DORM_TZ = "America/Los_Angeles";
const dormFmt = new Intl.DateTimeFormat("en-US", {
    timeZone: DORM_TZ, hourCycle: "h23", weekday: "short",
    year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric"
});

// Dia/hora no dormitório agora + diferença para UTC (em minutos)
function dormClock(ms) {
    const p = Object.fromEntries(dormFmt.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
    const hour = Number(p.hour) % 24;
    const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), hour, Number(p.minute));
    return { day: DAY_SHORT.indexOf(p.weekday), hour, offsetMin: Math.round((asUtc - Math.floor(ms / 60000) * 60000) / 60000) };
}

const pad2 = n => String(n).padStart(2, "0");

// As contagens ficam em UTC ("u{dia}h{hora}"), que é o que o servidor consegue conferir
function utcCellFor(day, hour, offsetMin) {
    const idx = ((day * 24 + hour - Math.round(offsetMin / 60)) % 168 + 168) % 168;
    return `u${Math.floor(idx / 24)}h${pad2(idx % 24)}`;
}

function hourLabel(h) {
    const d = new Date(2000, 0, 1, h);
    return d.toLocaleTimeString([], { hour: "numeric" });
}

// Soma +1 no horário em que o ciclo começou (estatística anônima, sem nome/quarto).
// O servidor confere a hora pelo início real da máquina e aceita só uma vez por ciclo.
async function recordUsage(m, id) {
    try {
        const snap = await machinesCol.doc(String(id)).get({ source: "server" });
        const d = snap.data();
        if (!d || !d.startTime || d.ownerUid !== (state.user && state.user.uid)) return;
        const started = d.startTime.toDate();
        const cell = `u${started.getUTCDay()}h${pad2(started.getUTCHours())}`;
        const startMs = Math.floor(d.startTime.toMillis());
        const inc = firebase.firestore.FieldValue.increment(1);
        const batch = db.batch();
        batch.set(statsCol.doc(m.dorm).collection("starts").doc(`${id}_${startMs}`), {});
        batch.set(statsCol.doc(m.dorm), { [cell]: inc, total: inc, last: cell, lastMachine: String(id) }, { merge: true });
        await batch.commit();
    } catch (err) {
        console.warn("Usage not recorded:", err);
    }
}

let busyKey = null;
function renderBusy(now) {
    const el = $("#busy");
    if (!el) return;
    if (!state.loaded || !machinesInDorm().length) { if (el.innerHTML) el.innerHTML = ""; busyKey = null; return; }

    const stats = state.stats[state.dorm] || {};
    const clock = dormClock(now);
    const day = state.busyDay === null ? clock.day : state.busyDay;
    const isToday = day === clock.day;
    const curHour = clock.hour;
    const countAt = (d, h) => Number(stats[utcCellFor(d, h, clock.offsetMin)]) || 0;
    const counts = Array.from({ length: 24 }, (_, h) => countAt(day, h));
    const total = Number(stats.total) || 0;

    const key = [state.dorm, day, clock.day, isToday ? curHour : -1, total, counts.join(",")].join("|");
    if (key === busyKey) return;
    busyKey = key;

    // Escala pelo maior valor da semana, para comparar dias entre si
    let weekMax = 0;
    for (let d = 0; d < 7; d++) for (let h = 0; h < 24; h++) weekMax = Math.max(weekMax, countAt(d, h));
    const enough = total >= 10;

    const level = c => {
        if (!weekMax || !c) return "quiet";
        const r = c / weekMax;
        return r >= 0.66 ? "busy" : r >= 0.33 ? "moderate" : "quiet";
    };

    // Horário mais tranquilo do dia (entre 7h e 23h)
    let bestHour = null;
    for (let h = 7; h <= 23; h++) {
        if (isToday && h < curHour) continue;
        if (bestHour === null || counts[h] < counts[bestHour]) bestHour = h;
    }

    let insight;
    if (!enough) {
        insight = `📈 Collecting data — busy times get accurate after a few days of use (${total} cycle${total === 1 ? "" : "s"} so far).`;
    } else {
        const nowText = { quiet: "🟢 Usually quiet right now", moderate: "🟡 Usually a bit busy right now", busy: "🔴 Usually busy right now" }[level(counts[curHour])];
        insight = `${isToday ? `<strong>${nowText}</strong>. ` : ""}Quietest ${isToday ? "later today" : `on ${DAY_LONG[day]}`}: <strong>${bestHour !== null ? hourLabel(bestHour) : "—"}</strong>`;
    }

    // Monta a estrutura uma vez; depois só atualiza (mantém foco, dica aberta e rolagem)
    if (el.dataset.dorm !== state.dorm || !el.querySelector(".busy-card")) {
        el.dataset.dorm = state.dorm;
        const ticks = [0, 6, 12, 18, 23].map(h => `<span style="left:${((h + 0.5) / 24) * 100}%">${esc(hourLabel(h))}</span>`).join("");
        el.innerHTML = `
            <h2 class="section-title">When it's busy</h2>
            <div class="busy-card">
                <div class="busy-days" role="group" aria-label="Day of week">
                    ${DAY_SHORT.map((d, i) => `<button class="chip busy-day" data-action="busy-day" data-day="${i}" aria-pressed="false">${d}</button>`).join("")}
                </div>
                <p class="busy-insight"></p>
                <div class="busy-chart" role="list">
                    ${Array.from({ length: 24 }, () => `<div class="busy-col" tabindex="0" role="listitem"><span class="busy-bar" style="height:0%"></span></div>`).join("")}
                </div>
                <div class="busy-axis" aria-hidden="true">${ticks}</div>
                <p class="busy-foot">Taller bar = more people starting a load at that hour. Tap a bar for details.</p>
            </div>`;
    }

    $$(".busy-day", el).forEach((btn, i) => {
        const label = i === clock.day ? "Today" : DAY_SHORT[i];
        if (btn.textContent !== label) btn.textContent = label;
        btn.setAttribute("aria-pressed", String(i === day));
    });
    const insightEl = $(".busy-insight", el);
    if (insightEl.innerHTML !== insight) insightEl.innerHTML = insight;
    $(".busy-chart", el).setAttribute("aria-label", `Cycles started per hour on ${DAY_LONG[day]}`);
    $$(".busy-col", el).forEach((col, h) => {
        const c = counts[h];
        const pct = weekMax ? Math.max(c ? 6 : 0, Math.round((c / weekMax) * 100)) : 0;
        const tip = `${DAY_SHORT[day]} ${hourLabel(h)}: ${c} cycle${c === 1 ? "" : "s"} started (${level(c)})`;
        col.classList.toggle("is-now", isToday && h === curHour);
        col.setAttribute("aria-label", tip);
        col.setAttribute("data-tip", tip);
        $(".busy-bar", col).style.height = pct + "%";
    });
}

/* ==========================================================================
   Formulários
   ========================================================================== */
// Nome e quarto: se o celular já lembra, mostra uma linha curta em vez dos campos
function whoFieldsHTML(name, room, { verb, namePh, roomPh }) {
    const known = !!(name && room);
    return `
            ${known ? `<div class="who-known"><span>${verb} as <strong>${esc(name)}</strong>, room ${esc(room)}</span><button type="button" class="link-btn" data-action="edit-who">Not you? Change</button></div>` : ""}
            <div class="field-row who-fields" ${known ? "hidden" : ""}>
                <div class="field">
                    <label for="f-user">Your name</label>
                    <input id="f-user" name="user" maxlength="40" autocomplete="given-name" placeholder="${namePh}" value="${esc(name)}" required ${name ? "" : "autofocus"}>
                </div>
                <div class="field">
                    <label for="f-room">Room</label>
                    <input id="f-room" name="room" maxlength="10" placeholder="${roomPh}" value="${esc(room)}" required ${name && !room ? "autofocus" : ""}>
                </div>
            </div>`;
}

function openStartForm(id) {
    const m = findMachine(id);
    if (!m) return;
    if (m.status !== "available") { toast("This machine isn't free anymore", "", "warn"); openMachineSheet(id); return; }
    const q = queueFor(id);
    const myEntry = q.find(e => state.user && e.uid === state.user.uid);
    const profile = loadProfile();
    const name = myEntry ? myEntry.user : (profile.user || "");
    const room = myEntry ? myEntry.room : (profile.room || "");
    const lastMins = Number(store.get(`laundryhub_last_${m.type}`, "")) || DEFAULT_CYCLE_MIN[m.type];
    const t = turnOf(m);
    const someoneElseFirst = q.length && (!state.user || q[0].uid !== state.user.uid) && !(t && t.open);

    openSheet(`
        <h2 id="sheet-title">Start ${esc(m.name)}</h2>
        <p class="sheet-sub">Only this phone will be able to stop it early.</p>
        ${someoneElseFirst ? `<div class="notice info">⚡ <span><strong>${esc(q[0].user)}</strong> (Room ${esc(q[0].room)}) is #1 in line.</span></div>` : ""}
        <form data-form="start" data-id="${Number(id)}" novalidate>
            ${whoFieldsHTML(name, room, { verb: "Starting", namePh: "e.g. JC", roomPh: "e.g. 06" })}
            <div class="field">
                <label>Cycle length</label>
                <div class="chips" role="group" aria-label="Duration presets">
                    ${DURATION_PRESETS.map(p => `<button type="button" class="chip" data-action="set-duration" data-mins="${p}" aria-pressed="${p === lastMins}">${p} min</button>`).join("")}
                </div>
                <div class="stepper">
                    <button type="button" data-action="adjust-duration" data-delta="-5" aria-label="5 minutes less">−</button>
                    <input id="f-mins" name="mins" type="number" inputmode="numeric" min="1" max="${MAX_CYCLE_MIN}" step="1" value="${lastMins}" aria-label="Minutes">
                    <button type="button" data-action="adjust-duration" data-delta="5" aria-label="5 minutes more">+</button>
                    <span class="unit">min</span>
                </div>
            </div>
            <div class="btn-stack">
                <button class="btn btn-primary" type="submit" ${name ? "autofocus" : ""}>Start ${m.type === "dryer" ? "drying" : "washing"}</button>
                <button class="btn btn-ghost" type="button" data-action="open-machine" data-id="${Number(id)}">Back</button>
            </div>
        </form>`, { mode: "form" });
}

function syncDurationChips(form) {
    const val = Number($("#f-mins", form).value);
    $$(".chip[data-mins]", form).forEach(c => c.setAttribute("aria-pressed", String(Number(c.dataset.mins) === val)));
}

async function submitStart(form) {
    const id = Number(form.dataset.id);
    const user = form.user.value.trim();
    const room = form.room.value.trim();
    const mins = Number(form.mins.value);
    const m = findMachine(id);

    if (!user || !room) { toast("Please enter your name and room", "", "warn"); (user ? form.room : form.user).focus(); return; }
    if (!Number.isInteger(mins) || mins < 1 || mins > MAX_CYCLE_MIN) { toast(`Duration must be 1–${MAX_CYCLE_MIN} minutes`, "", "warn"); form.mins.focus(); return; }
    if (!state.user || !m) { toast("Still connecting — try again in a moment", "", "warn"); return; }

    // Alguém está na frente na fila: pede confirmação antes de "furar"
    const q = queueFor(id);
    const t = turnOf(m);
    const askedToSkip = q.length > 0 && q[0].uid !== state.user.uid && !(t && t.open);
    if (askedToSkip) {
        const go = await confirmSheet({
            title: `${q[0].user} is next in line`,
            message: `If you start now, it will be recorded as <strong>cutting the line</strong> and the admin will be notified. You may receive a penalty.<br><br>Only start if <strong>${esc(q[0].user)}</strong> (room ${esc(q[0].room)}) isn't around or said you can go first.`,
            confirmText: "Start anyway",
            cancelText: "Go back",
            tone: "danger"
        });
        if (!go) { openMachineSheet(id); return; }
    }

    setBusy(form, true);
    // O 1º perdeu a vez e ainda não saiu da fila: tira antes de ligar (senão ele fica para a próxima)
    if (t && t.open && !m.turnKicked && q[0].uid !== state.user.uid) await expireTurn(m);
    const batch = db.batch();
    const myEntry = queueFor(id).find(e => e.uid === state.user.uid);
    const eventId = addEvent(batch, m, askedToSkip ? "line_cut" : "start", {
        actorName: user, actorRoom: room, ownerUid: state.user.uid, ownerName: user, ownerRoom: room,
        endAt: null, durationMin: mins
    });
    batch.update(machinesCol.doc(String(id)), {
        status: "in-use", user, room, ownerUid: state.user.uid,
        startTime: serverTime(), durationMin: mins, reported: false,
        lastEvent: eventId,
        ...(myEntry ? { queueCount: incQueue(-1) } : {})
    });
    if (myEntry) batch.delete(queueCol.doc(myEntry.docId));

    saveProfile(user, room);
    store.set(`laundryhub_last_${m.type}`, String(mins));
    unlockAudio();

    const ok = await runWrite(batch.commit(), `${m.name} started — ${mins} min`);
    setBusy(form, false);
    if (ok) {
        openMachineSheet(id);
        recordUsage(m, id);
        maybeAskNotifications(); // para avisar quando a roupa ficar pronta
    } else if (askedToSkip) {
        openMachineSheet(id); // o formulário já foi trocado pela confirmação
    }
}

function openJoinForm(id) {
    const m = findMachine(id);
    if (!m) return;
    const profile = loadProfile();
    const pos = queueFor(id).length;
    const now = Date.now();
    const eta = etaFor(m, pos, now);
    openSheet(`
        <h2 id="sheet-title">Join ${esc(m.name)} waitlist</h2>
        <p class="sheet-sub">You'll be #${pos + 1} in line${eta ? `, with your turn around <strong>${fmtClock(eta)}</strong>` : ""}. Keep the app open or installed to get an alert.</p>
        <form data-form="join" data-id="${Number(id)}" novalidate>
            ${whoFieldsHTML(profile.user || "", profile.room || "", { verb: "Joining", namePh: "e.g. Henry", roomPh: "e.g. 90" })}
            <div class="btn-stack">
                <button class="btn btn-primary" type="submit" ${profile.user ? "autofocus" : ""}>Join waitlist</button>
                <button class="btn btn-ghost" type="button" data-action="open-machine" data-id="${Number(id)}">Back</button>
            </div>
        </form>`, { mode: "form" });
}

async function submitJoin(form) {
    const id = Number(form.dataset.id);
    const user = form.user.value.trim();
    const room = form.room.value.trim();
    if (!user || !room) { toast("Please enter your name and room", "", "warn"); return; }
    if (!state.user) { toast("Still connecting — try again in a moment", "", "warn"); return; }
    if (myQueueIndex(id) >= 0) { toast("You're already in this waitlist", "", "warn"); openMachineSheet(id); return; }

    setBusy(form, true);
    saveProfile(user, room);
    unlockAudio();
    const m = findMachine(id);
    // Fila vazia numa máquina livre: a vez de quem entra começa agora
    const startsTurn = m.status === "available" && queueFor(id).length === 0;
    const batch = db.batch();
    batch.set(queueCol.doc(`${id}_${state.user.uid}`), {
        machineId: String(id), uid: state.user.uid, user, room, joinedAt: serverTime()
    });
    const eventId = addEvent(batch, m, "queue_join", { actorName: user, actorRoom: room, ownerUid: m.ownerUid, ownerName: m.user, ownerRoom: m.room });
    batch.update(machinesCol.doc(String(id)), {
        queueCount: incQueue(1), lastEvent: eventId,
        ...(startsTurn ? { turnSince: serverTime(), turnKicked: false } : {})
    });
    const ok = await runWrite(batch.commit(), "You joined the waitlist");
    setBusy(form, false);
    if (ok) {
        openMachineSheet(id);
        maybeAskNotifications();
    }
}

function setBusy(form, busy) {
    $$("button, input, select, textarea", form).forEach(el => { el.disabled = busy; });
}

/* ==========================================================================
   Ações de máquina
   ========================================================================== */
// Lote "máquina fica livre" + registro de quem/como (o servidor confere o tipo)
function releaseBatch(m, type, status = "available") {
    const batch = db.batch();
    const eventId = addEvent(batch, m, type);
    batch.update(machinesCol.doc(String(m.id)), {
        status, ...CLEARED_SESSION, lastEvent: eventId,
        // ficou livre: a vez do 1º da fila (15 min) começa agora
        ...(status === "available" ? { turnSince: serverTime(), turnKicked: false } : {})
    });
    if (status === "available") {
        const commit = batch.commit.bind(batch);
        batch.commit = () => commit().then(r => { pingPush(); return r; });
    }
    return batch;
}

async function releaseMachine(id) {
    const m = findMachine(id);
    if (!m) return;
    const v = viewOf(m);

    if (v.visual === "done") {
        const ok = await confirmSheet({
            title: isMine(m) ? "Picked up your laundry?" : `Empty ${m.name}?`,
            message: isMine(m) ? "The machine will be marked as free." : `Confirm that <strong>${esc(m.user)}</strong>'s finished load was taken out.`,
            confirmText: "Yes, it's empty",
            tone: "done"
        });
        if (!ok) return openMachineSheet(id);
        const myWasher = isMine(m) && m.type === "washer";
        const done = await runWrite(releaseBatch(m, isMine(m) ? "pickup" : "emptied").commit(), `${m.name} is free now`);
        if (done && myWasher && dryersIn(m.dorm).length) return openDryerPicker(m.dorm);
        return done ? openMachineSheet(id) : closeSheet();
    }

    if (isMine(m) && isRunning(v)) {
        const ok = await confirmSheet({
            title: "Stop your cycle early?",
            message: `${m.name} will be marked as free for the next person.`,
            confirmText: "Stop & release",
            tone: "danger"
        });
        if (!ok) return openMachineSheet(id);
        const done = await runWrite(releaseBatch(m, "stop_early").commit(), `${m.name} released`);
        return done ? openMachineSheet(id) : closeSheet();
    }

    toast("Only the owner can stop it early", "", "warn");
}

async function reportBroken(id) {
    const m = findMachine(id);
    if (!m) return;
    const ok = await confirmSheet({
        title: `Report ${m.name} as broken?`,
        message: "It will show as out of order for everyone until an admin fixes it.",
        confirmText: "Report broken",
        tone: "danger"
    });
    if (!ok) return openMachineSheet(id);
    await runWrite(releaseBatch(m, "report_broken", "broken").commit(), `${m.name} marked as out of order`);
    openMachineSheet(id);
}

async function reportOverdue(id) {
    const m = findMachine(id);
    if (!m) return;
    const batch = db.batch();
    const eventId = addEvent(batch, m, "report_overdue");
    batch.update(machinesCol.doc(String(id)), { reported: true, lastEvent: eventId });
    await runWrite(batch.commit(), "Forgotten clothes reported. The admin can see it.");
}

async function leaveQueue(docId) {
    const entry = state.queue.find(e => e.docId === docId);
    if (!entry) return;
    const isMe = state.user && entry.uid === state.user.uid;
    const ok = await confirmSheet({
        title: isMe ? "Leave the waitlist?" : `Remove ${entry.user}?`,
        message: isMe ? "You'll lose your spot in line." : "They will be removed from this waitlist.",
        confirmText: isMe ? "Leave" : "Remove",
        tone: "danger"
    });
    const machineId = Number(entry.machineId);
    const m = findMachine(machineId);
    if (ok && m) {
        // O 1º saiu com a máquina livre (e ainda dentro do prazo): a vez do próximo começa agora
        const t = turnOf(m);
        const restarts = !!(t && t.head.docId === docId && !t.expired);
        const batch = db.batch();
        batch.delete(queueCol.doc(docId));
        const eventId = addEvent(batch, m, isMe ? "queue_leave" : "admin_queue_remove", isMe
            ? { actorName: entry.user, actorRoom: entry.room, ownerUid: m.ownerUid, ownerName: m.user, ownerRoom: m.room }
            : { ownerUid: m.ownerUid, ownerName: m.user, ownerRoom: m.room });
        batch.update(machinesCol.doc(String(machineId)), {
            queueCount: incQueue(-1), lastEvent: eventId,
            ...(restarts ? { turnSince: serverTime(), turnKicked: false } : {})
        });
        if (await runWrite(batch.commit(), isMe ? "You left the waitlist" : "Removed from waitlist") && restarts) pingPush();
    }
    openMachineSheet(machineId);
}

/* ---------- Vez de 15 min: tira da fila quem não apareceu ---------- */
// Qualquer celular com o app aberto faz isso (o servidor só deixa depois dos 15 min,
// e só 1 pessoa por vez). Quem saiu recebe o aviso no próprio app.
const expireTried = new Map();
async function expireTurn(m) {
    const t = turnOf(m);
    if (!t || !t.open || m.turnKicked || !state.user || t.head.joinedAt > m.turnSince) return false;
    expireTried.set(t.head.docId, Date.now());
    const batch = db.batch();
    batch.delete(queueCol.doc(t.head.docId));
    const eventId = addEvent(batch, m, "queue_expired", {
        ownerUid: t.head.uid, ownerName: t.head.user, ownerRoom: t.head.room, endAt: null
    });
    batch.update(machinesCol.doc(String(m.id)), { queueCount: incQueue(-1), turnKicked: true, lastEvent: eventId });
    try {
        await batch.commit();
        pingPush(); // o próximo da fila fica sabendo que a máquina está aberta
        return true;
    } catch (err) {
        console.warn("Turn expiry skipped:", err && err.code); // outro celular já fez, ou o servidor ainda não liberou
        return false;
    }
}

function maybeExpireTurns(now) {
    if (!state.user || state.fromCache || !navigator.onLine) return;
    state.machines.forEach(m => {
        if (!isVisibleDorm(m.dorm) || m.turnKicked) return;
        const t = turnOf(m, now);
        if (!t || !t.open || t.head.joinedAt > m.turnSince) return;
        if (now - (expireTried.get(t.head.docId) || 0) < 30000) return;
        expireTurn(m);
    });
}

/* ---------- Chamar o 1º da fila ---------- */
async function nudgeHead(id) {
    const m = findMachine(id);
    const head = m && queueFor(id)[0];
    if (!m || !head || !state.user || head.uid === state.user.uid) return;
    const from = (loadProfile().user || "Someone").slice(0, 40);
    try {
        await nudgesCol.doc(head.uid).set({ machineId: String(id), fromName: from, at: serverTime() });
        pingPush();
        toast(`${head.user} was notified`, "They'll get a phone alert if they turned on alerts.", "success");
    } catch (err) {
        if (err && err.code === "permission-denied") toast(`${head.user} was just notified`, "You can notify them again in a couple of minutes.", "warn");
        else toast("Couldn't notify them", friendlyError(err), "error");
    }
}

/* ---------- Recado da máquina ---------- */
function openNoteForm(id) {
    const m = findMachine(id);
    if (!m) return;
    const profile = loadProfile();
    openSheet(`
        <h2 id="sheet-title">📝 Note on ${esc(m.name)}</h2>
        <p class="sheet-sub">Everyone in your dorm sees it on this machine until someone changes or removes it.</p>
        <form data-form="note" data-id="${Number(id)}" novalidate>
            <div class="field">
                <label for="f-note">Note</label>
                <textarea id="f-note" name="note" maxlength="${NOTE_MAX}" placeholder="e.g. Takes 2 cycles to dry. / Back in 5, please don't move my clothes." autofocus>${esc(m.note)}</textarea>
            </div>
            <div class="field">
                <label for="f-noteby">Your name</label>
                <input id="f-noteby" name="by" maxlength="40" placeholder="e.g. Maria" value="${esc(profile.user || "")}">
            </div>
            <div class="btn-stack">
                <button class="btn btn-primary" type="submit">Save note</button>
                ${m.note ? `<button class="btn btn-danger-soft" type="button" data-action="clear-note" data-id="${Number(id)}">Remove note</button>` : ""}
                <button class="btn btn-ghost" type="button" data-action="open-machine" data-id="${Number(id)}">Back</button>
            </div>
        </form>`, { mode: "form" });
}

async function saveNote(id, text, by) {
    const m = findMachine(id);
    if (!m || !state.user) { toast("Still connecting — try again in a moment", "", "warn"); return false; }
    const note = String(text).trim().slice(0, NOTE_MAX);
    const name = String(by || loadProfile().user || "Someone").trim().slice(0, 40) || "Someone";
    const batch = db.batch();
    const eventId = addEvent(batch, m, "note", { note, actorName: name });
    batch.update(machinesCol.doc(String(id)), { note, noteBy: note ? name : "", noteAt: serverTime(), lastEvent: eventId });
    return runWrite(batch.commit(), note ? "Note saved" : "Note removed");
}

async function submitNote(form) {
    const id = Number(form.dataset.id);
    const text = form.note.value.trim();
    if (!text) { toast("Write a note first", "Or tap Remove note.", "warn"); form.note.focus(); return; }
    setBusy(form, true);
    const ok = await saveNote(id, text, form.by.value.trim());
    setBusy(form, false);
    if (ok) openMachineSheet(id);
}

/* ---------- Lavou: passar para a secadora ---------- */
function dryersIn(dorm) {
    return state.machines.filter(x => x.type === "dryer" && x.dorm === dorm).sort(byName);
}

function openDryerPicker(dorm) {
    const now = Date.now();
    openSheet(dryerPickerHTML(dorm, now), { mode: "dryers" });
    sheet.dorm = dorm;
    updateTimers(now);
}

function dryerPickerHTML(dorm, now) {
    const rows = dryersIn(dorm).map(d => {
        const v = viewOf(d, now);
        const id = Number(d.id);
        const q = queueFor(d.id);
        const myPos = myQueueIndex(d.id);
        const t = turnOf(d, now);
        let led, sub, action = "open-machine", go = "Open", disabled = false;
        if (v.visual === "free") {
            led = "FREE";
            if (!q.length || myPos === 0 || (t && t.open)) {
                sub = myPos === 0 ? "It's your turn" : "Free now";
                action = "start-form"; go = "Start";
            } else if (myPos > 0) {
                sub = `You're #${myPos + 1} in line`;
            } else {
                sub = `${esc(q[0].user)} is next in line`;
                action = "join-form"; go = "Join line";
            }
        } else if (isRunning(v)) {
            led = `<span data-timer="${id}" data-kind="left"></span>`;
            sub = isMine(d) ? "Yours" : `Free around ${fmtClock(v.end)}${q.length ? `, ${q.length} waiting` : ""}`;
            if (myPos >= 0) { sub = `You're #${myPos + 1} in line`; }
            else if (!isMine(d)) { action = "join-form"; go = "Join line"; }
        } else if (v.visual === "done") {
            led = "DONE";
            sub = "Done, waiting to be emptied";
        } else {
            led = "ERR"; sub = "Out of order"; go = ""; disabled = true;
        }
        return `
            <button class="pick-row is-${v.visual}" data-action="${action}" data-id="${id}" ${disabled ? "disabled" : ""}>
                <span class="led led-${v.visual}">${led}</span>
                <span class="pick-text"><strong>${esc(d.name)}</strong><small>${sub}</small></span>
                ${go ? `<span class="pick-go">${go}</span>` : ""}
            </button>`;
    }).join("");
    return `
        <h2 id="sheet-title">Move to a dryer?</h2>
        <p class="sheet-sub">Your washer is free now. Pick a dryer for your load.</p>
        <div class="pick-list">${rows}</div>
        <div class="btn-stack"><button class="btn btn-ghost" data-action="close-sheet">No thanks</button></div>`;
}

function requireAdmin(action) {
    if (state.isAdmin) action();
    else openAdminLogin(action);
}

function wrongDorm(m) {
    if (isAdminOf(m.dorm)) return false;
    toast(`You're an admin of the ${dormLabel(state.adminDorm)} only`, `${m.name} is in the ${dormLabel(m.dorm)}.`, "warn");
    return true;
}

function adminFix(id) {
    requireAdmin(async () => {
        const m = findMachine(id);
        if (!m || wrongDorm(m)) return;
        await runWrite(releaseBatch(m, "admin_fix").commit(), `${m.name} is fixed and free`);
        openMachineSheet(id);
    });
}

function adminRelease(id) {
    requireAdmin(async () => {
        const m = findMachine(id);
        if (!m || wrongDorm(m)) return;
        const ok = await confirmSheet({
            title: `Force release ${m.name}?`,
            message: `This ends <strong>${esc(m.user || "the current")}</strong>'s session.`,
            confirmText: "Force release",
            tone: "danger"
        });
        if (ok) await runWrite(releaseBatch(m, "admin_release").commit(), `Admin released ${m.name}`);
        openMachineSheet(id);
    });
}

/* ==========================================================================
   Menu, admin, feedback
   ========================================================================== */
function currentTheme() {
    const t = store.get("laundryhub_theme", "system");
    return t === "light" || t === "dark" ? t : "system";
}

function applyTheme(t) {
    if (t === "system") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", t);
    store.set("laundryhub_theme", t);
}

function effectiveDark() {
    const t = currentTheme();
    return t === "dark" || (t === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
}

function notifStatus() {
    if (!("Notification" in window)) return { label: "Not supported on this browser", on: false, blocked: true };
    if (Notification.permission === "granted") return { label: "On", on: true };
    if (Notification.permission === "denied") return { label: "Blocked in browser settings", on: false, blocked: true };
    return { label: "Off — tap to enable", on: false };
}

function openMenu() {
    const n = notifStatus();
    const theme = currentTheme();
    const canInstall = !isStandalone() && (deferredInstall || isIOS());
    const item = (action, icon, text, sub = "") =>
        `<li><button class="menu-item" data-action="${action}"><span class="mi-icon">${icon}</span><span class="mi-text">${text}${sub ? `<small>${sub}</small>` : ""}</span></button></li>`;

    openSheet(`
        <h2 id="sheet-title">Menu</h2>
        <ul class="menu-list">
            ${canInstall ? item("install-app", "📲", "Install LaundryHub", "Add it to your home screen like an app") : ""}
            ${item("enable-notifs", n.on ? "🔔" : "🔕", "Alerts", esc(n.label))}
            ${item("feedback-form", "💬", "Send feedback", "Ideas, bugs or dorm rules")}
            ${!state.isAdmin && !testMode ? item("change-dorm", DORMS[state.dorm].icon, "Your dorm", esc(dormLabel(state.dorm)) + ", tap to change") : ""}
        </ul>

        <p class="menu-group-title">Appearance</p>
        <div class="segmented" role="group" aria-label="Theme">
            ${["system", "light", "dark"].map(t => `<button data-action="set-theme" data-theme-value="${t}" aria-pressed="${t === theme}">${t === "system" ? "Auto" : t[0].toUpperCase() + t.slice(1)}</button>`).join("")}
        </div>

        <p class="menu-group-title">Admin</p>
        <ul class="menu-list">
            ${state.isAdmin
                ? item("admin-audit", "📒", "Activity log", (() => { const n = unreviewedFlags().length; return n ? `${n} new ${n === 1 ? "thing needs" : "things need"} attention` : `Everything from the last ${AUDIT_KEEP_DAYS} days, who and when`; })()) +
                  (isFullAdmin() ? item("admin-inbox", "📋", "Feedback inbox") : "") +
                  item("admin-qr", "🔳", "Print machine QR codes", "Stick one on each machine") +
                  (isOwnerUser() ? item("admin-team", "👥", "Admins", "Add or remove admins") : "") +
                  item("admin-logout", "🚪", "Log out of admin")
                : item("admin-login", "🛡️", "Admin login")}
        </ul>
        <div class="btn-stack"><button class="btn btn-ghost" data-action="close-sheet">Close</button></div>`, { mode: "menu" });
}

let afterAdminLogin = null;
function openAdminLogin(onSuccess = null) {
    afterAdminLogin = onSuccess;
    openSheet(`
        <h2 id="sheet-title">🛡️ Admin login</h2>
        <p class="sheet-sub">Logging in ends your anonymous session on this phone, so you can't stop early a cycle you started before.</p>
        <form data-form="admin-login" novalidate>
            <div class="field">
                <label for="f-login">Username</label>
                <input id="f-login" name="login" type="text" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" autofocus>
            </div>
            <div class="field">
                <label for="f-pass">Password</label>
                <input id="f-pass" name="password" type="password" autocomplete="current-password">
            </div>
            <div class="btn-stack">
                <button class="btn btn-primary" type="submit">Log in</button>
                <button class="btn btn-ghost" type="button" data-action="close-sheet">Cancel</button>
            </div>
        </form>`, { mode: "form", onClose: () => { afterAdminLogin = null; } });
}

async function submitAdminLogin(form) {
    const login = normalizeUsername(form.login.value);
    const password = form.password.value;
    if (!login || !password) { toast("Enter username and password", "", "warn"); return; }
    setBusy(form, true);
    try {
        const cred = await auth.signInWithEmailAndPassword(loginEmailFor(login), password);
        const rec = await fetchAdminRecord(cred.user.uid);
        if (!rec) {
            await auth.signOut();
            toast("This account is not an administrator", "", "error");
            setBusy(form, false);
            return;
        }
        const next = afterAdminLogin;
        afterAdminLogin = null;
        state.adminDorm = adminDormOf(rec);
        if (rec.mustChangePassword === true) {
            // Primeiro acesso: precisa trocar a senha provisória antes de qualquer coisa
            state.isAdmin = false;
            openChangePassword(next, password);
            return;
        }
        state.isAdmin = true;
        syncDormToRole();
        startListeners(); // garante a consulta do log certa para este admin
        toast("Logged in as admin", state.adminDorm === "all" ? "" : `You manage the ${dormLabel(state.adminDorm)}.`, "success");
        refresh();
        if (next) next(); else closeSheet();
    } catch (err) {
        console.error(err);
        toast("Login failed", friendlyError(err), "error");
        setBusy(form, false);
    }
}

async function adminLogout() {
    const ok = await confirmSheet({ title: "Log out of admin?", confirmText: "Log out", tone: "danger" });
    if (!ok) return;
    closeSheet();
    await auth.signOut(); // volta sozinho para uma conta anônima
    toast("Logged out", "", "success");
}

function isOwnerUser() {
    return !!state.user && state.user.uid === OWNER_UID && state.isAdmin;
}

/* ---------- Primeiro acesso: trocar a senha provisória ---------- */
let afterPasswordChange = null;
let tempPassword = null;
function openChangePassword(onDone = null, temp = null) {
    if (sheet.open && sheet.mode === "password") return;
    afterPasswordChange = onDone;
    tempPassword = temp;
    const email = (auth.currentUser && auth.currentUser.email) || "";
    const username = email.endsWith("@" + ADMIN_LOGIN_DOMAIN) ? email.split("@")[0] : email;
    openSheet(`
        <h2 id="sheet-title">🔑 Choose your own password</h2>
        <p class="sheet-sub">Welcome, ${esc(username)}! This is your first login, so replace the temporary password you were given with one only you know.</p>
        <form data-form="change-password" novalidate>
            <input type="text" name="username" value="${esc(username)}" autocomplete="username" hidden>
            <div class="field">
                <label for="f-newpass">New password</label>
                <input id="f-newpass" name="password" type="password" autocomplete="new-password" minlength="${MIN_ADMIN_PASSWORD}" autofocus>
                <span class="field-hint">At least ${MIN_ADMIN_PASSWORD} characters, different from the temporary one.</span>
            </div>
            <div class="field">
                <label for="f-newpass2">Type it again</label>
                <input id="f-newpass2" name="password2" type="password" autocomplete="new-password">
            </div>
            <div class="btn-stack">
                <button class="btn btn-primary" type="submit">Save password</button>
                <button class="btn btn-ghost" type="button" data-action="close-sheet">Log out</button>
            </div>
        </form>`, {
        mode: "password",
        // Fechou sem trocar a senha: sai da conta (o admin não fica ativo assim)
        onClose: () => {
            afterPasswordChange = null;
            tempPassword = null;
            auth.signOut().then(() => toast("Logged out", "You need to choose a new password before using admin tools.", "warn"));
        }
    });
}

async function submitChangePassword(form) {
    const password = form.password.value;
    if (password.length < MIN_ADMIN_PASSWORD) { toast(`Use at least ${MIN_ADMIN_PASSWORD} characters`, "", "warn"); return; }
    if (password !== form.password2.value) { toast("The two passwords don't match", "", "warn"); return; }
    if (tempPassword && password === tempPassword) { toast("Choose a different password", "It must not be the temporary one.", "warn"); return; }
    const user = auth.currentUser;
    if (!user || user.isAnonymous) { closeSheet(); return; }
    setBusy(form, true);
    try {
        await user.updatePassword(password);
        await adminsCol.doc(user.uid).update({ mustChangePassword: false, passwordChangedAt: serverTime() });
        state.isAdmin = true;
        syncDormToRole();
        tempPassword = null;
        const next = afterPasswordChange;
        afterPasswordChange = null;
        sheet.onClose = null; // trocou com sucesso: fechar não desloga
        startListeners();     // agora com os dados de admin (log de atividade etc.)
        toast("Password saved", "You're logged in as admin.", "success");
        refresh();
        if (next) next(); else closeSheet();
    } catch (err) {
        console.error(err);
        toast("Couldn't save the password", friendlyError(err), "error");
        setBusy(form, false);
    }
}

/* ---------- Gerenciar admins (só o dono) ---------- */
function randomPassword(len = 10) {
    const chars = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789";
    const bytes = crypto.getRandomValues(new Uint8Array(len));
    return Array.from(bytes, b => chars[b % chars.length]).join("");
}

let lastCreatedAdmin = null; // credenciais para entregar (só na memória, até fechar o painel)
async function openAdminsSheet() {
    if (!isOwnerUser()) { toast("Only the owner can manage admins", "", "warn"); return; }
    let docs;
    try {
        docs = (await adminsCol.get()).docs;
    } catch (err) {
        console.error(err);
        toast("Couldn't load admins", friendlyError(err), "error");
        return;
    }
    const me = state.user.uid;
    const rows = docs.map(d => ({ uid: d.id, ...d.data() }))
        .sort((a, b) => (a.uid === OWNER_UID ? -1 : b.uid === OWNER_UID ? 1 : (a.username || "").localeCompare(b.username || "")));
    const list = rows.map(a => {
        const name = a.username || (a.uid === OWNER_UID ? "Owner" : "Admin (email login)");
        const dormText = adminDormOf(a) === "all" ? "Both dorms" : dormLabel(a.dorm);
        const status = a.uid === me ? "You"
            : a.mustChangePassword ? "Hasn't logged in yet"
            : "Active";
        const since = [dormText, a.createdAt ? `added ${a.createdAt.toDate().toLocaleDateString()}` : ""].filter(Boolean).join(", ");
        return `
            <div class="fb-item admin-row">
                <div class="fb-meta"><strong>${esc(name)}</strong><span>${esc(status)}</span></div>
                ${since ? `<p class="field-hint">${esc(since)}</p>` : ""}
                ${a.uid !== me ? `<button class="link-btn" data-action="remove-admin" data-uid="${esc(a.uid)}" data-name="${esc(name)}">Remove</button>` : ""}
            </div>`;
    }).join("");

    const created = lastCreatedAdmin ? `
        <div class="notice success admin-created">
            <span>✅</span>
            <div>
                <strong>${esc(lastCreatedAdmin.username)} was added as admin of the ${esc(lastCreatedAdmin.dorm === "all" ? "both dorms" : dormLabel(lastCreatedAdmin.dorm))}.</strong> Give them these details. They'll have to choose a new password the first time they log in.
                <dl class="cred">
                    <dt>Username</dt><dd>${esc(lastCreatedAdmin.username)}</dd>
                    <dt>Temporary password</dt><dd>${esc(lastCreatedAdmin.password)}</dd>
                </dl>
                <button class="btn btn-secondary btn-sm" data-action="copy-admin-creds">Copy</button>
            </div>
        </div>` : "";

    openSheet(`
        <h2 id="sheet-title">👥 Admins</h2>
        <p class="sheet-sub">Admins can fix and release machines, remove people from waitlists and see the activity log, only in their own dorm. Only you can add or remove admins, and only admins of both dorms read feedback.</p>
        ${created}
        <div class="sheet-section">${list}</div>

        <p class="menu-group-title">Add an admin</p>
        <form data-form="add-admin" novalidate>
            <div class="field">
                <label for="f-newadmin">Username</label>
                <input id="f-newadmin" name="username" type="text" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" maxlength="20">
                <span class="field-hint">3 to 20 characters: letters, numbers, dot, dash or underscore.</span>
            </div>
            <div class="field">
                <label for="f-admindorm">Which dorm?</label>
                <select id="f-admindorm" name="dorm">
                    <option value="boys">${esc(dormLabel("boys"))} only</option>
                    <option value="girls">${esc(dormLabel("girls"))} only</option>
                    <option value="all">Both dorms</option>
                </select>
            </div>
            <div class="field">
                <label for="f-temppass">Temporary password</label>
                <div class="input-with-btn">
                    <input id="f-temppass" name="password" type="text" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" value="${esc(randomPassword())}">
                    <button class="btn btn-secondary btn-sm" type="button" data-action="gen-temp-pass">New</button>
                </div>
                <span class="field-hint">They'll replace it on their first login.</span>
            </div>
            <div class="btn-stack">
                <button class="btn btn-primary" type="submit">Add admin</button>
                <button class="btn btn-ghost" type="button" data-action="open-menu">Back</button>
            </div>
        </form>`, { mode: "admins", onClose: () => { lastCreatedAdmin = null; } });
}

async function submitAddAdmin(form) {
    const username = normalizeUsername(form.username.value);
    const password = form.password.value;
    const dorm = ["boys", "girls", "all"].includes(form.dorm.value) ? form.dorm.value : "boys";
    if (!validUsername(username)) { toast("Check the username", "3 to 20 characters: letters, numbers, dot, dash or underscore.", "warn"); return; }
    if (password.length < MIN_ADMIN_PASSWORD) { toast(`Temporary password needs at least ${MIN_ADMIN_PASSWORD} characters`, "", "warn"); return; }
    setBusy(form, true);
    // Cria a conta num app Firebase separado, para não trocar a sessão do dono
    let helper = null;
    try {
        helper = firebase.initializeApp(firebaseConfig, `admin-create-${Date.now()}`);
        if (APP_CHECK_SITE_KEY && firebase.appCheck) {
            firebase.appCheck(helper).activate(new firebase.appCheck.ReCaptchaEnterpriseProvider(APP_CHECK_SITE_KEY), true);
        }
        const helperAuth = firebase.auth(helper);
        await helperAuth.setPersistence(firebase.auth.Auth.Persistence.NONE);
        const cred = await helperAuth.createUserWithEmailAndPassword(loginEmailFor(username), password);
        const uid = cred.user.uid;
        await helperAuth.signOut();
        await adminsCol.doc(uid).set({ username, dorm, mustChangePassword: true, createdBy: state.user.uid, createdAt: serverTime() });
        lastCreatedAdmin = { username, password, dorm };
        sheet.onClose = null;
        await openAdminsSheet();
    } catch (err) {
        console.error(err);
        const extra = err && err.code === "auth/email-already-in-use"
            ? " If it belonged to a removed admin, delete that user in Firebase Console → Authentication first, or pick another username."
            : "";
        toast("Couldn't add admin", friendlyError(err) + extra, "error");
        setBusy(form, false);
    } finally {
        if (helper) helper.delete().catch(() => {});
    }
}

async function removeAdmin(uid, name) {
    const ok = await confirmSheet({
        title: `Remove ${name}?`,
        message: "They lose admin access right away. Their login stops working for admin tools.",
        confirmText: "Remove",
        tone: "danger"
    });
    if (ok) await runWrite(adminsCol.doc(uid).delete(), `${name} is no longer an admin`);
    lastCreatedAdmin = null;
    openAdminsSheet();
}

async function copyAdminCreds() {
    if (!lastCreatedAdmin) return;
    const where = lastCreatedAdmin.dorm === "all" ? "both dorms" : dormLabel(lastCreatedAdmin.dorm);
    const text = `LaundryHub admin (${where})\nSite: ${location.origin}\nUsername: ${lastCreatedAdmin.username}\nTemporary password: ${lastCreatedAdmin.password}\nYou'll choose your own password on the first login (Menu → Admin login).`;
    try {
        await navigator.clipboard.writeText(text);
        toast("Copied", "Paste it in a private message to them.", "success");
    } catch {
        toast("Couldn't copy", "Select the text and copy it by hand.", "warn");
    }
}

function openFeedbackForm() {
    openSheet(`
        <h2 id="sheet-title">💬 Send feedback</h2>
        <p class="sheet-sub">Got an idea or found a bug? Let JC know!</p>
        <form data-form="feedback" novalidate>
            <div class="field">
                <label for="f-type">Category</label>
                <select id="f-type" name="type">
                    ${FEEDBACK_TYPES.map(t => `<option value="${esc(t.value)}">${esc(t.label)}</option>`).join("")}
                </select>
            </div>
            <div class="field">
                <label for="f-author">Name / room <span class="field-hint">(optional)</span></label>
                <input id="f-author" name="author" maxlength="60" placeholder="e.g. Alex (Room 12)">
            </div>
            <div class="field">
                <label for="f-msg">Message</label>
                <textarea id="f-msg" name="msg" maxlength="1000" placeholder="Write your message here…" autofocus></textarea>
            </div>
            <div class="btn-stack">
                <button class="btn btn-primary" type="submit">Send</button>
                <button class="btn btn-ghost" type="button" data-action="close-sheet">Cancel</button>
            </div>
        </form>`, { mode: "form" });
}

async function submitFeedback(form) {
    const type = form.type.value;
    const author = form.author.value.trim() || "Anonymous";
    const msg = form.msg.value.trim();
    if (!msg) { toast("Please write a message first", "", "warn"); form.msg.focus(); return; }
    if (!FEEDBACK_TYPES.some(t => t.value === type) || !state.user) return;
    setBusy(form, true);
    // A mensagem e o "carimbo de tempo" vão juntos; as regras limitam a 1 a cada 2 min
    const batch = db.batch();
    batch.set(db.collection("feedbackLimits").doc(state.user.uid), { lastAt: serverTime() });
    batch.set(feedbackCol.doc(), { type, author, msg, uid: state.user.uid, createdAt: serverTime() });
    try {
        await batch.commit();
        toast("Thanks! Your feedback was sent.", "", "success");
        closeSheet();
    } catch (err) {
        console.error(err);
        if (err && err.code === "permission-denied") toast("Please wait a bit", "You can send another message in a couple of minutes.", "warn");
        else toast("Couldn't send feedback", friendlyError(err), "error");
        setBusy(form, false);
    }
}

async function openInbox() {
    let docs = [];
    try {
        docs = (await feedbackCol.orderBy("createdAt", "desc").limit(200).get()).docs;
    } catch (err) {
        console.error(err);
        toast("Couldn't load feedback", friendlyError(err), "error");
        return;
    }
    const list = docs.length
        ? docs.map(doc => {
            const f = doc.data();
            const date = f.legacyDate || (f.createdAt ? f.createdAt.toDate().toLocaleString() : "");
            return `
                <div class="fb-item">
                    <div class="fb-meta"><strong>${esc(f.type)}, from ${esc(f.author)}</strong><span>${esc(date)}</span></div>
                    <p>${esc(f.msg)}</p>
                    <button class="link-btn" data-action="delete-feedback" data-doc="${esc(doc.id)}">Delete</button>
                </div>`;
        }).join("")
        : `<p class="queue-empty">No feedback messages yet.</p>`;

    openSheet(`
        <h2 id="sheet-title">📋 Feedback inbox (${docs.length})</h2>
        <div class="sheet-section">${list}</div>
        <div class="btn-stack"><button class="btn btn-ghost" data-action="open-menu">Back</button></div>`, { mode: "inbox" });
}

async function deleteFeedback(docId) {
    const ok = await confirmSheet({ title: "Delete this message?", confirmText: "Delete", tone: "danger" });
    if (ok) await runWrite(feedbackCol.doc(docId).delete(), "Feedback deleted");
    openInbox();
}

function openQrSheet() {
    const list = state.machines.filter(m => m.dorm !== "test" && isAdminOf(m.dorm));
    openSheet(`
        <h2 id="sheet-title">🔳 Machine QR codes</h2>
        <p class="sheet-sub">Print and stick one on each machine. Scanning opens that machine directly, ready to start or join the waitlist.</p>
        <ul class="menu-list">${list.map(m => `<li class="menu-item"><span class="mi-icon">${m.type === "dryer" ? "🔥" : "🫧"}</span><span class="mi-text">${esc(m.name)}<small>${esc(dormLabel(m.dorm))}</small></span></li>`).join("")}</ul>
        <div class="btn-stack">
            <button class="btn btn-primary" data-action="print-qr">Print QR codes</button>
            <button class="btn btn-ghost" data-action="open-menu">Back</button>
        </div>`, { mode: "qr" });
}

function loadQrLib() {
    if (window.qrcode) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const s = document.createElement("script");
        s.src = "https://cdnjs.cloudflare.com/ajax/libs/qrcode-generator/1.4.4/qrcode.min.js";
        s.onload = resolve;
        s.onerror = () => reject(new Error("Could not load QR library"));
        document.head.appendChild(s);
    });
}

async function buildQrPrintArea() {
    await loadQrLib();
    const base = location.origin + location.pathname;
    const list = state.machines.filter(m => m.dorm !== "test" && isAdminOf(m.dorm));
    $("#print-area").innerHTML = list.map(m => {
        const qr = window.qrcode(0, "M");
        qr.addData(`${base}?m=${Number(m.id)}`);
        qr.make();
        return `
            <div class="qr-card">
                ${qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true })}
                <strong>${esc(m.name)}</strong>
                <span>${esc(dormLabel(m.dorm))}, LaundryHub</span>
                <small>Scan to start this machine or join its waitlist</small>
            </div>`;
    }).join("");
    return list.length;
}

async function printQr() {
    try {
        await buildQrPrintArea();
        closeSheet();
        setTimeout(() => window.print(), 300);
    } catch (err) {
        console.error(err);
        toast("Couldn't create QR codes", "Check your connection.", "error");
    }
}

/* ==========================================================================
   Notificações, som e vibração
   ========================================================================== */
const notifiedEvents = new Set();
const previousVisual = {};
let firstEventCheck = true;

function checkMachineEvents(now) {
    state.machines.forEach(m => {
        if (!isVisibleDorm(m.dorm)) return;
        const v = viewOf(m, now);
        const prev = previousVisual[m.id];

        // Ciclo terminou
        if (v.visual === "done") {
            const key = `done:${m.id}:${m.startTime}`;
            if (!notifiedEvents.has(key)) {
                notifiedEvents.add(key);
                if (!firstEventCheck) {
                    const first = queueFor(m.id)[0];
                    if (isMine(m)) {
                        alertUser(`Your laundry is done! 🧺`, `${m.name} (${dormLabel(m.dorm)}) finished. Please pick it up.`, { personal: true, type: "done" });
                    } else if (first && state.user && first.uid === state.user.uid) {
                        alertUser(`${m.name} just finished`, `You're next in line — it will be free as soon as it's emptied.`, { personal: true, type: "done" });
                    } else if (m.dorm === state.dorm) {
                        alertUser(`${m.name} finished`, `${m.user}'s cycle is done.`, { type: "done" });
                    }
                }
            }
        }

        // Vez na fila: 15 min para ligar depois que a máquina fica livre
        const t = turnOf(m, now);
        if (t && state.user) {
            const me = state.user.uid;
            const inLine = queueFor(m.id).some(e => e.uid === me);
            const iAmHead = t.head.uid === me;
            const k = `${m.id}:${m.turnSince}`;
            if (iAmHead && !t.expired && !notifiedEvents.has(`turn:${k}`)) {
                notifiedEvents.add(`turn:${k}`);
                const joinedWhileFree = t.head.joinedAt >= m.turnSince - 10000; // entrou com a máquina já livre (folga: horários estimados)
                if (!firstEventCheck && !joinedWhileFree) {
                    alertUser(`It's your turn! 🎉`, `${m.name} (${dormLabel(m.dorm)}) is free. You have 15 minutes to start it.`, { personal: true, type: "success" });
                }
            }
            if (iAmHead && !t.expired && t.left <= 5 * 60000 && !notifiedEvents.has(`warn:${k}`)) {
                notifiedEvents.add(`warn:${k}`);
                alertUser(`5 minutes left ⏱️`, `Start ${m.name} soon or you'll lose your spot in line.`, { personal: true, type: "warn" });
            }
            if (t.expired && inLine && !notifiedEvents.has(`over:${k}`)) {
                notifiedEvents.add(`over:${k}`);
                if (iAmHead && !m.turnKicked) {
                    alertUser(`You lost your spot on ${m.name}`, `It was free for 15 minutes, so anyone can use it now.`, { personal: true, type: "warn" });
                } else {
                    alertUser(`${m.name} is open to anyone`, `${t.head.user} didn't start it within 15 minutes. First come, first served!`, { personal: true, type: "info" });
                }
            }
        }
        previousVisual[m.id] = v.visual;
    });
    firstEventCheck = false;
}

function alertUser(title, body, { personal = false, type = "info" } = {}) {
    toast(title, body, type);
    if (personal || document.hidden) systemNotify(title, body);
    if (personal) {
        try { navigator.vibrate && navigator.vibrate([220, 100, 220]); } catch { /* ignore */ }
        beep();
    }
}

async function systemNotify(title, body) {
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    try {
        const reg = navigator.serviceWorker && await navigator.serviceWorker.getRegistration();
        if (reg) {
            await reg.showNotification(title, { body, icon: "icon-192.png", badge: "icon-192.png", tag: title, renotify: true, vibrate: [220, 100, 220] });
            return;
        }
    } catch { /* fallback abaixo */ }
    try { new Notification(title, { body, icon: "icon-192.png" }); } catch { /* ignore */ }
}

async function enableNotifications() {
    if (!("Notification" in window)) { toast("Alerts aren't supported here", isIOS() ? "On iPhone, install the app to the home screen first." : "", "warn"); return; }
    if (Notification.permission === "denied") { toast("Alerts are blocked", "Allow notifications for this site in your browser settings.", "warn"); return; }
    const result = await Notification.requestPermission();
    unlockAudio();
    if (result === "granted") {
        store.set("laundryhub_notif_asked", "1");
        const pushOk = await ensurePushSubscription(true);
        toast("Alerts are on 🔔", pushOk
            ? "We'll let you know when it's your turn or your laundry is done, even with the app closed."
            : (isIOS() && !isStandalone()
                ? "To get alerts with the app closed, add LaundryHub to your Home Screen first."
                : "We'll let you know while LaundryHub is open."), "success");
    }
    else toast("Alerts are off", "You'll still see alerts while the app is open.", "warn");
    if (sheet.open && sheet.mode === "menu") openMenu();
}

/* ---------- Web push: avisos mesmo com o app fechado ---------- */
function vapidKeyBytes() {
    const b64 = (VAPID_PUBLIC_KEY + "=".repeat((4 - VAPID_PUBLIC_KEY.length % 4) % 4)).replace(/-/g, "+").replace(/_/g, "/");
    return Uint8Array.from(atob(b64), c => c.charCodeAt(0));
}

// Inscreve este celular e guarda a inscrição em pushSubs/{uid}. Devolve true se ficou ativo.
async function ensurePushSubscription(force = false) {
    try {
        if (!state.user || !("serviceWorker" in navigator) || !("PushManager" in window)) return false;
        if (!("Notification" in window) || Notification.permission !== "granted") return false;
        const reg = await navigator.serviceWorker.ready;
        let sub = await reg.pushManager.getSubscription();
        if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: vapidKeyBytes() });
        const j = sub.toJSON();
        const sig = `${state.user.uid}|${j.endpoint}`;
        if (!force && store.get("laundryhub_push_sig") === sig) return true;
        await db.collection("pushSubs").doc(state.user.uid).set({
            endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth, at: serverTime()
        });
        store.set("laundryhub_push_sig", sig);
        return true;
    } catch (err) {
        console.warn("Push subscription failed:", err);
        return false;
    }
}

// Pede para o servidor conferir e mandar os avisos devidos (ex.: a vez do próximo da fila)
let pingTimer = null;
function pingPush() {
    clearTimeout(pingTimer);
    pingTimer = setTimeout(async () => {
        try {
            if (!state.user) return;
            const token = await state.user.getIdToken();
            await fetch(PUSH_CHECK_URL, { method: "POST", headers: { Authorization: `Bearer ${token}` }, keepalive: true });
        } catch (err) {
            console.warn("Push check failed:", err);
        }
    }, 800); // dá tempo da gravação chegar ao servidor
}

function maybeAskNotifications() {
    if (!("Notification" in window) || Notification.permission !== "default") return;
    if (store.get("laundryhub_notif_asked") === "1") return;
    store.set("laundryhub_notif_asked", "1");
    setTimeout(async () => {
        const ok = await confirmSheet({
            title: "Get an alert when it's your turn?",
            message: "We'll notify you when the machine is free or your laundry is done.",
            confirmText: "Turn on alerts",
            cancelText: "Not now"
        });
        if (ok) { closeSheet(); enableNotifications(); }
    }, 600);
}

let audioCtx = null;
function unlockAudio() {
    try {
        if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        if (audioCtx.state === "suspended") audioCtx.resume();
    } catch { /* ignore */ }
}

function beep() {
    if (!audioCtx || audioCtx.state !== "running") return;
    try {
        const t = audioCtx.currentTime;
        [0, 0.18, 0.36].forEach((offset, i) => {
            const osc = audioCtx.createOscillator();
            const gain = audioCtx.createGain();
            osc.type = "sine";
            osc.frequency.value = [880, 1100, 1320][i];
            gain.gain.setValueAtTime(0.0001, t + offset);
            gain.gain.exponentialRampToValueAtTime(0.2, t + offset + 0.02);
            gain.gain.exponentialRampToValueAtTime(0.0001, t + offset + 0.16);
            osc.connect(gain).connect(audioCtx.destination);
            osc.start(t + offset);
            osc.stop(t + offset + 0.18);
        });
    } catch { /* ignore */ }
}

/* ==========================================================================
   Toasts
   ========================================================================== */
function toast(title, body = "", type = "info") {
    const wrap = $("#toasts");
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.setAttribute("role", type === "error" ? "alert" : "status");
    el.innerHTML = `<div class="t-text"><strong>${esc(title)}</strong>${body ? esc(body) : ""}</div><button aria-label="Dismiss">×</button>`;
    const remove = () => { el.classList.add("leaving"); setTimeout(() => el.remove(), 250); };
    $("button", el).addEventListener("click", remove);
    wrap.appendChild(el);
    while (wrap.children.length > 3) wrap.firstElementChild.remove();
    setTimeout(remove, type === "error" ? 7000 : 5000);
}

/* ==========================================================================
   Instalação (PWA)
   ========================================================================== */
let deferredInstall = null;
const isStandalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredInstall = e;
    renderInstallBanner();
});

window.addEventListener("appinstalled", () => {
    deferredInstall = null;
    store.set("laundryhub_install_dismissed", "1");
    renderInstallBanner();
    toast("LaundryHub installed 🎉", "Open it from your home screen.", "success");
});

function renderInstallBanner() {
    const b = $("#install-banner");
    const show = !isStandalone() && store.get("laundryhub_install_dismissed") !== "1" && (deferredInstall || isIOS());
    b.hidden = !show;
    if (!show) return;
    b.innerHTML = deferredInstall
        ? `<img src="icon-192.png" alt=""><div class="ib-text"><strong>Install LaundryHub</strong>Open it like an app, right from your home screen.</div>
           <button class="btn btn-primary btn-sm" data-action="install-app">Install</button><button class="btn btn-ghost btn-sm" data-action="dismiss-install" aria-label="Dismiss">✕</button>`
        : `<img src="icon-192.png" alt=""><div class="ib-text"><strong>Add to Home Screen</strong>Tap <b>Share</b> ⬆️ then <b>“Add to Home Screen”</b>.</div>
           <button class="btn btn-ghost btn-sm" data-action="dismiss-install" aria-label="Dismiss">✕</button>`;
}

async function installApp() {
    if (deferredInstall) {
        deferredInstall.prompt();
        await deferredInstall.userChoice.catch(() => null);
        deferredInstall = null;
        renderInstallBanner();
        if (sheet.open) closeSheet();
    } else if (isIOS()) {
        toast("Install on iPhone", "Tap Share ⬆️ in Safari, then “Add to Home Screen”.", "info");
    }
}

/* ==========================================================================
   Eventos (delegação)
   ========================================================================== */
// Líder: fica no dormitório dele. Aluno/visitante: volta para o dormitório escolhido.
function syncDormToRole() {
    if (testMode) return;
    if (state.isAdmin && state.adminDorm !== "all") state.dorm = state.adminDorm;
    else if (!state.isAdmin) state.dorm = homeDorm() || state.dorm;
    if (state.dorm === "test") state.dorm = "boys";
}

function chooseDorm(dorm, toastIt = true) {
    if (dorm !== "boys" && dorm !== "girls") return;
    store.set("selectedDorm", dorm);
    if (!state.isAdmin || isFullAdmin()) state.dorm = dorm;
    if (sheet.open && sheet.mode === "dorm-pick") { sheet.onClose = null; closeSheet(); }
    if (toastIt) toast(`Showing the ${dormLabel(dorm)}`, "You can change it in the menu.", "success");
    refresh();
}

function openDormPicker() {
    openSheet(`
        <h2 id="sheet-title">Which dorm do you live in?</h2>
        <p class="sheet-sub">You'll only see the machines in your dorm, and the other dorm won't see who's using yours. You can change it later in the menu.</p>
        <div class="dorm-pick">
            ${["boys", "girls"].map(d => `<button class="btn btn-secondary" data-action="choose-dorm" data-dorm="${d}">${DORMS[d].icon} ${esc(dormLabel(d))}</button>`).join("")}
        </div>`, { mode: "dorm-pick" });
}

function setDorm(dorm) {
    if (!DORMS[dorm] || !isVisibleDorm(dorm) || dorm === state.dorm) return;
    state.dorm = dorm;
    if (dorm !== "test") store.set("selectedDorm", dorm);
    refresh();
}

const ACTIONS = {
    "switch-dorm": d => setDorm(d.dorm),
    "choose-dorm": d => chooseDorm(d.dorm),
    "change-dorm": () => openDormPicker(),
    "open-machine": d => openMachineSheet(Number(d.id)),
    "start-form": d => openStartForm(Number(d.id)),
    "join-form": d => openJoinForm(Number(d.id)),
    "release": d => releaseMachine(Number(d.id)),
    "leave-queue": d => leaveQueue(d.doc),
    "report-broken": d => reportBroken(Number(d.id)),
    "report-overdue": d => reportOverdue(Number(d.id)),
    "admin-fix": d => adminFix(Number(d.id)),
    "admin-release": d => adminRelease(Number(d.id)),
    "nudge": d => nudgeHead(Number(d.id)),
    "note-form": d => openNoteForm(Number(d.id)),
    "clear-note": async d => { if (await saveNote(Number(d.id), "", "")) openMachineSheet(Number(d.id)); },
    "set-duration": (d, el) => {
        const form = el.closest("form");
        $("#f-mins", form).value = d.mins;
        syncDurationChips(form);
    },
    "adjust-duration": (d, el) => {
        const form = el.closest("form");
        const input = $("#f-mins", form);
        const next = Math.min(MAX_CYCLE_MIN, Math.max(1, (Number(input.value) || 0) + Number(d.delta)));
        input.value = next;
        syncDurationChips(form);
    },
    "open-menu": () => openMenu(),
    "busy-day": d => {
        const day = Number(d.day);
        state.busyDay = day === dormClock(Date.now()).day ? null : day;
        refresh();
    },
    "close-sheet": () => closeSheet(),
    "confirm-yes": () => { const r = confirmResolver; confirmResolver = null; if (r) r(true); },
    "confirm-no": () => {
        const r = confirmResolver;
        confirmResolver = null;
        if (r) r(false);
        // Se quem pediu a confirmação não abriu outro painel, fecha este
        setTimeout(() => { if (sheet.open && sheet.mode === "confirm") closeSheet(); }, 0);
    },
    "toggle-theme": () => applyTheme(effectiveDark() ? "light" : "dark"),
    "set-theme": d => { applyTheme(d.themeValue); openMenu(); },
    "enable-notifs": () => enableNotifications(),
    "install-app": () => installApp(),
    "dismiss-install": () => { store.set("laundryhub_install_dismissed", "1"); renderInstallBanner(); },
    "feedback-form": () => openFeedbackForm(),
    "admin-login": () => openAdminLogin(() => openMenu()),
    "admin-logout": () => adminLogout(),
    "admin-inbox": () => requireAdmin(() => isFullAdmin() ? openInbox() : toast("Feedback goes to the owner", "", "info")),
    "admin-audit": () => requireAdmin(openAuditSheet),
    "audit-filter": d => { state.auditFilter = d.filter; refreshAuditSheet(); },
    "audit-reviewed": () => markAuditReviewed(),
    "delete-feedback": d => deleteFeedback(d.doc),
    "admin-qr": () => requireAdmin(openQrSheet),
    "admin-team": () => requireAdmin(openAdminsSheet),
    "remove-admin": d => removeAdmin(d.uid, d.name),
    "copy-admin-creds": () => copyAdminCreds(),
    "edit-who": (d, el) => {
        const form = el.closest("form");
        const row = $(".who-known", form);
        if (row) row.remove();
        $(".who-fields", form).hidden = false;
        $("#f-user", form).focus();
    },
    "gen-temp-pass": (d, el) => { $("#f-temppass", el.closest("form")).value = randomPassword(); },
    "print-qr": () => printQr(),
    "reload": () => location.reload()
};

document.addEventListener("click", (e) => {
    const el = e.target.closest("[data-action]");
    if (!el || el.disabled) return;
    const fn = ACTIONS[el.dataset.action];
    if (!fn) return;
    e.preventDefault();
    unlockAudio();
    fn(el.dataset, el);
});

const FORMS = {
    "start": submitStart,
    "join": submitJoin,
    "note": submitNote,
    "admin-login": submitAdminLogin,
    "change-password": submitChangePassword,
    "add-admin": submitAddAdmin,
    "feedback": submitFeedback
};

document.addEventListener("submit", (e) => {
    const form = e.target.closest("form[data-form]");
    if (!form) return;
    e.preventDefault();
    const fn = FORMS[form.dataset.form];
    if (fn) fn(form);
});

document.addEventListener("input", (e) => {
    if (e.target.id === "f-mins") syncDurationChips(e.target.closest("form"));
});

window.addEventListener("online", refresh);
window.addEventListener("offline", refresh);
document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });

/* ==========================================================================
   Início
   ========================================================================== */
if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
        navigator.serviceWorker.register("sw.js").catch(err => console.warn("SW registration failed:", err));
    });
}

renderInstallBanner();
refresh();
// 1ª visita: pergunta o dormitório (a não ser que tenha vindo pelo QR de uma máquina)
if (!testMode && !homeDorm() && !pendingDeepLink) openDormPicker();
setInterval(() => refresh(), 1000);
