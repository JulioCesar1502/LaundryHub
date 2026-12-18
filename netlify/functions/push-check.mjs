// Chamada pelo app logo depois de liberar uma máquina, sair da fila ou chamar alguém:
// confere o Firestore e manda as notificações que ficaram devidas (na hora).
import { verifyUser, runCheck } from "../lib/push.mjs";

export default async (req) => {
    if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
    const user = await verifyUser(req);
    if (!user) return new Response("Unauthorized", { status: 401 });
    try {
        return Response.json(await runCheck());
    } catch (err) {
        console.error("push-check failed", err);
        return new Response("Error", { status: 500 });
    }
};

export const config = { path: "/api/push-check" };
