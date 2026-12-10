import { handleEvent } from "@/lib/engine";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  let event: any;
  try {
    event = JSON.parse(await req.text());
  } catch {
    return Response.json({ error: "MALFORMED_JSON" }, { status: 400 });
  }
  if (event === null || typeof event !== "object" || Array.isArray(event)) {
    return Response.json({ error: "MALFORMED_JSON" }, { status: 400 });
  }
  try {
    const { status, body } = await handleEvent(event);
    return Response.json(body, { status });
  } catch (err) {
    console.error("decide failed", err);
    return Response.json({ error: "INTERNAL" }, { status: 500 });
  }
}
