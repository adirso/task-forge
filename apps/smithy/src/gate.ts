import type { ApiClient } from "./api.js";

/** Review sign-off belongs to the runner credential, never the implementation subprocess. */
export async function approveReviewedGate(api: Pick<ApiClient, "request">, taskId: string, reviewedHead: string | null, checkoutHead: string | null, approvedStatus: string) {
  if (!reviewedHead || reviewedHead !== checkoutHead) return false;
  const { task } = await api.request(`/api/tasks/${taskId}`) as { task?: { status: string } };
  if (task?.status !== approvedStatus) return false;
  const { gate } = await api.request(`/api/tasks/${taskId}/gate`) as { gate?: { headSha: string } };
  if (gate?.headSha !== reviewedHead) return false;
  await api.request(`/api/tasks/${taskId}/gate/approve`, { method: "POST", body: JSON.stringify({ headSha: reviewedHead, deferUntilHuman: true }) });
  return true;
}
