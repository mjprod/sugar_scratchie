import { api, operatorFetch } from "./api";

export type ThemeSessionStatus = "fallback" | "draft" | "scheduled" | "running" | "ended";

export type ThemeSessionInfo = {
  id: string;
  label: string;
  acronym?: string | null;
  is_default: boolean;
  theme_ids: string[];
  /** Pack picked for this season. Null on a custom season follows the game default pack. */
  symbol_group_id?: string | null;
  /** Pack players get while this season is live. */
  effective_symbol_group_id?: string | null;
  starts_at?: string | null;
  ends_at?: string | null;
  status: ThemeSessionStatus;
  is_running: boolean;
  sort_order: number;
  /** Square still, e.g. "/seasons/summer/poster.webp?v=…". Null until one is uploaded. */
  poster?: string | null;
};

export async function fetchThemeSessions(): Promise<ThemeSessionInfo[]> {
  const data = await api<{ sessions: ThemeSessionInfo[] }>("/api/theme-sessions");
  return Array.isArray(data.sessions) ? data.sessions : [];
}

export async function createThemeSession(
  id: string,
  label: string,
  acronym: string,
  symbolGroupId?: string | null,
): Promise<ThemeSessionInfo> {
  return api<ThemeSessionInfo>("/api/theme-sessions", {
    method: "POST",
    body: JSON.stringify({
      id,
      label,
      acronym,
      ...(symbolGroupId ? { symbol_group_id: symbolGroupId } : {}),
    }),
  });
}

export async function updateThemeSession(
  sessionId: string,
  payload: { id: string; label: string; acronym: string; symbol_group_id?: string | null },
): Promise<ThemeSessionInfo> {
  return api<ThemeSessionInfo>(`/api/theme-sessions/${encodeURIComponent(sessionId)}`, {
    method: "PUT",
    body: JSON.stringify(payload),
  });
}

export async function setThemeSessionThemes(
  sessionId: string,
  themeIds: string[],
): Promise<ThemeSessionInfo> {
  return api<ThemeSessionInfo>(`/api/theme-sessions/${encodeURIComponent(sessionId)}/themes`, {
    method: "PUT",
    body: JSON.stringify({ theme_ids: themeIds }),
  });
}

export async function setThemeSessionWindow(
  sessionId: string,
  startsAt: string,
  endsAt: string,
): Promise<ThemeSessionInfo[]> {
  const data = await api<{ sessions: ThemeSessionInfo[] }>(
    `/api/theme-sessions/${encodeURIComponent(sessionId)}/schedule`,
    {
      method: "PUT",
      body: JSON.stringify({ starts_at: startsAt, ends_at: endsAt }),
    },
  );
  return Array.isArray(data.sessions) ? data.sessions : [];
}

export async function uploadThemeSessionPoster(
  sessionId: string,
  file: File,
): Promise<ThemeSessionInfo> {
  const form = new FormData();
  form.append("file", file);
  const response = await operatorFetch(
    `/api/theme-sessions/${encodeURIComponent(sessionId)}/poster`,
    { method: "POST", body: form },
  );
  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || response.statusText);
  }
  return response.json() as Promise<ThemeSessionInfo>;
}

export async function deleteThemeSessionPoster(sessionId: string): Promise<ThemeSessionInfo> {
  return api<ThemeSessionInfo>(`/api/theme-sessions/${encodeURIComponent(sessionId)}/poster`, {
    method: "DELETE",
  });
}

export type SeasonInviteStatus = "invited" | "accepted" | "declined";

export type SeasonInviteInfo = {
  id: string;
  pre_influencer_id: string;
  name: string;
  email: string;
  model_id?: string | null;
  status: SeasonInviteStatus;
  queue_position?: number | null;
  email_sent: boolean;
  invited_at: string;
  responded_at?: string | null;
};

export type SeasonInfluencerOption = {
  model_id: string;
  name: string;
  email: string;
};

export type SeasonRoster = {
  invites: SeasonInviteInfo[];
  available: SeasonInfluencerOption[];
};

function rosterFrom(data: { invites?: SeasonInviteInfo[]; available?: SeasonInfluencerOption[] }): SeasonRoster {
  return {
    invites: Array.isArray(data.invites) ? data.invites : [],
    available: Array.isArray(data.available) ? data.available : [],
  };
}

export async function fetchSeasonRoster(sessionId: string): Promise<SeasonRoster> {
  const data = await api<{ invites: SeasonInviteInfo[]; available: SeasonInfluencerOption[] }>(
    `/api/theme-sessions/${encodeURIComponent(sessionId)}/invites`,
  );
  return rosterFrom(data);
}

export async function addSeasonInfluencer(
  sessionId: string,
  modelId: string,
  email?: string,
): Promise<SeasonRoster> {
  const data = await api<{ invites: SeasonInviteInfo[]; available: SeasonInfluencerOption[] }>(
    `/api/theme-sessions/${encodeURIComponent(sessionId)}/invites`,
    {
      method: "POST",
      body: JSON.stringify({ model_id: modelId, email: email?.trim() || null }),
    },
  );
  return rosterFrom(data);
}

export async function sendSeasonInfluencer(
  sessionId: string,
  inviteId: string,
  email?: string,
): Promise<SeasonRoster> {
  const data = await api<{ invites: SeasonInviteInfo[]; available: SeasonInfluencerOption[] }>(
    `/api/theme-sessions/${encodeURIComponent(sessionId)}/invites/${encodeURIComponent(inviteId)}/send`,
    {
      method: "POST",
      body: JSON.stringify({ email: email?.trim() || null }),
    },
  );
  return rosterFrom(data);
}

export async function removeSeasonInfluencer(sessionId: string, inviteId: string): Promise<SeasonRoster> {
  const data = await api<{ invites: SeasonInviteInfo[]; available: SeasonInfluencerOption[] }>(
    `/api/theme-sessions/${encodeURIComponent(sessionId)}/invites/${encodeURIComponent(inviteId)}`,
    { method: "DELETE" },
  );
  return rosterFrom(data);
}

export async function deleteThemeSession(sessionId: string): Promise<ThemeSessionInfo[]> {
  const data = await api<{ sessions: ThemeSessionInfo[] }>(
    `/api/theme-sessions/${encodeURIComponent(sessionId)}`,
    { method: "DELETE" },
  );
  return Array.isArray(data.sessions) ? data.sessions : [];
}
