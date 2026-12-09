import { fetchSeasonRoster, fetchThemeSessions, type ThemeSessionInfo } from "./shared/themeSessions";

/** A model that accepted a season and is waiting its turn to be made. */
export type ModelQueueSpot = {
  seasonId: string;
  seasonLabel: string;
  position: number;
};

export function modelQueueHref(spot: Pick<ModelQueueSpot, "seasonId">): string {
  return `/dashboard/gallery/models?season=${encodeURIComponent(spot.seasonId)}`;
}

export function ModelQueueLink({ spot }: { spot: ModelQueueSpot }) {
  return (
    <a className="model-queue-link" href={modelQueueHref(spot)}>
      Queue {spot.position}
      <span className="visually-hidden">. Open the models queue for {spot.seasonLabel}</span>
    </a>
  );
}

/** Prefer the live season when the same model is queued on more than one. */
export async function loadModelQueueSpots(): Promise<Map<string, ModelQueueSpot>> {
  const sessions = await fetchThemeSessions();
  const custom = sessions.filter((session) => !session.is_default);
  const ordered = [...custom].sort((a, b) => Number(b.is_running) - Number(a.is_running));
  const rosters = await Promise.all(
    ordered.map(async (session) => ({ session, roster: await fetchSeasonRoster(session.id) })),
  );
  const spots = new Map<string, ModelQueueSpot>();
  for (const { session, roster } of rosters) {
    for (const invite of roster.invites) {
      const modelId = invite.model_id?.trim() ?? "";
      if (!modelId || invite.status !== "accepted" || invite.queue_position == null) continue;
      if (spots.has(modelId)) continue;
      spots.set(modelId, {
        seasonId: session.id,
        seasonLabel: session.label,
        position: invite.queue_position,
      });
    }
  }
  return spots;
}

export function pickQueueSeason(sessions: ThemeSessionInfo[], requested: string): string {
  const custom = sessions.filter((session) => !session.is_default);
  if (requested && custom.some((session) => session.id === requested)) return requested;
  return custom.find((session) => session.is_running)?.id || custom[0]?.id || "";
}
