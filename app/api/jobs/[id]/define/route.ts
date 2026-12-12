import { aiErrorResponse } from "@/lib/ai-errors";
import { withApiKey } from "@/lib/generate";
import { defineForJob, type DefineRequest } from "@/lib/service";

export const maxDuration = 60;

/** A short definition of a term the user highlighted on a card, for its back. */
export async function POST(request: Request, ctx: RouteContext<"/api/jobs/[id]/define">) {
  const { id } = await ctx.params;
  const body = (await request.json()) as DefineRequest;
  try {
    const key = request.headers.get("x-ai-key");
    return Response.json(await withApiKey(key, () => defineForJob(id, body)));
  } catch (e) {
    return aiErrorResponse(e);
  }
}
