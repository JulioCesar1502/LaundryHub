// LaundryHub: notificações com o app fechado (web push).
// Lê o estado real no Firestore (conta de serviço) e manda cada aviso uma vez só
// (pushLog/{chave} é criado antes do envio; se já existe, outro envio já cuidou).
import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import webpush from "web-push";

const TURN_MS = 15 * 60 * 1000;
const WARN_AT_MS = 10 * 60 * 1000;     // "faltam 5 min" depois de 10 min de vez
const DONE_WINDOW_MS = 30 * 60 * 1000; // não avisa ciclos que acabaram há muito tempo
const NUDGE_WINDOW_MS = 10 * 60 * 1000;
const LOG_TTL_MS = 3 * 24 * 3600 * 1000;
const DORM_LABEL = { boys: "Boys Dorm", girls: "Girls Dorm", test: "Test" };
const PUSH_HOST = /^https:\/\/(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9.-]+\.notify\.windows\.com)\//;

function app() {
    if (!getApps().length) {
        initializeApp({
            credential: cert({
                projectId: "laundryhub-375bb",
                clientEmail: process.env.FB_CLIENT_EMAIL,
                // guardada em base64 (o valor começa com "-----" e confunde a linha de comando)
                privateKey: Buffer.from(process.env.FB_PRIVATE_KEY_B64 || "", "base64").toString("utf8")
            })
        });
        webpush.setVapidDetails(process.env.URL || "https://github.com/JulioCesar1502/LaundryHub", process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
    }
    return getApps()[0];
}

export async function verifyUser(req) {
    const m = /^Bearer (.+)$/.exec(req.headers.get("authorization") || "");
    if (!m) return null;
    try { return await getAuth(app()).verifyIdToken(m[1]); } catch { return null; }
}

const ms = t => (t instanceof Timestamp ? t.toMillis() : null);
const label = m => `${m.name} (${DORM_LABEL[m.dorm] || m.dorm})`;

// Quais avisos deveriam ter saído agora
export function pendingAlerts(machines, queue, nudges, now) {
    const out = [];
    const byMachine = new Map();
    queue.forEach(e => {
        const k = String(e.machineId);
        if (!byMachine.has(k)) byMachine.set(k, []);
        byMachine.get(k).push(e);
    });
    byMachine.forEach(list => list.sort((a, b) => a.joinedAt - b.joinedAt || a.docId.localeCompare(b.docId)));

    for (const m of machines) {
        const url = `/?m=${m.id}`;
        // Ciclo terminou: avisa o dono
        if (m.status === "in-use" && m.ownerUid && m.startTime && m.durationMin > 0) {
            const end = m.startTime + m.durationMin * 60000;
            if (end <= now && now - end < DONE_WINDOW_MS) {
                out.push({ uid: m.ownerUid, key: `done_${m.id}_${m.startTime}`, url,
                    title: "Your laundry is done! 🧺", body: `${label(m)} finished. Please pick it up.` });
            }
        }
        // Máquina livre com fila: a vez do 1º (15 min)
        if (m.status === "available" && m.turnSince && !m.turnKicked) {
            const head = (byMachine.get(String(m.id)) || [])[0];
            const elapsed = now - m.turnSince;
            // Quem entrou na fila com a máquina já livre está lá; não precisa de aviso
            if (head && head.joinedAt < m.turnSince - 10000 && elapsed < TURN_MS) {
                out.push({ uid: head.uid, key: `turn_${m.id}_${m.turnSince}_${head.uid}`, url,
                    title: "It's your turn! 🎉", body: `${label(m)} is free. You have 15 minutes to start it.` });
                if (elapsed >= WARN_AT_MS) {
                    out.push({ uid: head.uid, key: `warn_${m.id}_${m.turnSince}_${head.uid}`, url,
                        title: "5 minutes left ⏱️", body: `Start ${m.name} soon or you'll lose your spot in line.` });
                }
            }
        }
    }
    // "Avisar que está livre"
    for (const n of nudges) {
        if (!n.at || now - n.at > NUDGE_WINDOW_MS) continue;
        const m = machines.find(x => String(x.id) === String(n.machineId));
        out.push({ uid: n.uid, key: `nudge_${n.uid}_${n.at}`, url: m ? `/?m=${m.id}` : "/",
            title: `${m ? m.name : "A machine"} is free for you 🔔`,
            body: `${String(n.fromName || "Someone").slice(0, 40)} says it's your turn. Start it soon or you'll lose your spot.` });
    }
    return out;
}

export async function runCheck() {
    const db = getFirestore(app());
    const now = Date.now();
    const [mSnap, qSnap, nSnap] = await Promise.all([
        db.collection("machines").get(),
        db.collection("queue").get(),
        db.collection("nudges").where("at", ">", Timestamp.fromMillis(now - NUDGE_WINDOW_MS)).get()
    ]);
    const machines = mSnap.docs.map(d => {
        const x = d.data();
        return {
            id: Number(x.id), dorm: x.dorm, name: String(x.name || "Machine"), status: x.status,
            ownerUid: x.ownerUid || null, startTime: ms(x.startTime), durationMin: Number(x.durationMin) || 0,
            turnSince: ms(x.turnSince), turnKicked: !!x.turnKicked
        };
    });
    const queue = qSnap.docs.map(d => {
        const x = d.data();
        return { docId: d.id, machineId: String(x.machineId), uid: x.uid, joinedAt: ms(x.joinedAt) || now };
    });
    const nudges = nSnap.docs.map(d => ({ uid: d.id, machineId: d.get("machineId"), fromName: d.get("fromName"), at: ms(d.get("at")) }));

    const alerts = pendingAlerts(machines, queue, nudges, now);
    if (!alerts.length) return { sent: 0, pending: 0 };

    // Já enviados?
    const logRefs = alerts.map(a => db.collection("pushLog").doc(a.key));
    const logs = await db.getAll(...logRefs);
    const fresh = alerts.filter((a, i) => !logs[i].exists);
    if (!fresh.length) return { sent: 0, pending: alerts.length };

    const uids = [...new Set(fresh.map(a => a.uid))];
    const subs = await db.getAll(...uids.map(u => db.collection("pushSubs").doc(u)));
    const subOf = new Map(subs.filter(s => s.exists).map(s => [s.id, s.data()]));

    let sent = 0;
    // Se a vez ainda não foi avisada e já está na hora do "5 min", manda só o de 5 min
    const keys = new Set(fresh.map(a => a.key));
    for (const a of fresh) {
        const sub = subOf.get(a.uid);
        if (a.key.startsWith("turn_") && keys.has(a.key.replace("turn_", "warn_"))) {
            await db.collection("pushLog").doc(a.key).create({ at: Timestamp.now(), expireAt: Timestamp.fromMillis(now + LOG_TTL_MS) }).catch(() => {});
            continue;
        }
        if (!sub || !PUSH_HOST.test(sub.endpoint || "")) continue;
        try {
            // Reserva a chave antes de enviar: se outro envio chegou primeiro, falha aqui
            await db.collection("pushLog").doc(a.key).create({ at: Timestamp.now(), expireAt: Timestamp.fromMillis(now + LOG_TTL_MS) });
        } catch { continue; }
        try {
            await webpush.sendNotification(
                { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
                JSON.stringify({ title: a.title, body: a.body, url: a.url, tag: a.title }),
                { TTL: 900, urgency: "high" }
            );
            sent++;
        } catch (err) {
            // Inscrição vencida (app desinstalado, permissão tirada): apaga
            if (err && (err.statusCode === 404 || err.statusCode === 410)) {
                await db.collection("pushSubs").doc(a.uid).delete().catch(() => {});
            } else {
                console.warn("push failed", a.key, err && err.statusCode, err && err.body);
            }
        }
    }
    return { sent, pending: alerts.length };
}
