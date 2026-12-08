import { AlertTriangle, LoaderCircle, Trash2 } from "lucide-react";
import {
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Checkbox,
  Code,
  Container,
  Flex,
  Grid,
  Heading,
  Select,
  Text,
  TextField,
} from "@radix-ui/themes";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchSymbolGroups, type SymbolGroupInfo } from "./shared/symbols";
import { fetchThemes, type ThemeInfo } from "./shared/themes";
import {
  createThemeSession,
  deleteThemeSession,
  deleteThemeSessionPoster,
  fetchThemeSessions,
  updateThemeSession,
  uploadThemeSessionPoster,
  addSeasonInfluencer,
  fetchSeasonRoster,
  removeSeasonInfluencer,
  sendSeasonInfluencer,
  setThemeSessionThemes,
  setThemeSessionWindow,
  type SeasonInfluencerOption,
  type SeasonInviteInfo,
  type SeasonRoster,
  type ThemeSessionInfo,
  type ThemeSessionStatus,
} from "./shared/themeSessions";

const iconProps = { size: 16, strokeWidth: 2 } as const;
const SESSION_ID_PATTERN = /^[a-z][a-z0-9_]*$/;
const ACRONYM_PATTERN = /^[A-Za-z]{2}$/;
/** Radix Select rejects empty values, so "follow the game default" gets a sentinel. */
const FOLLOW_DEFAULT_GROUP = "__follow_default__";
/** Display size for the season poster. The file itself is larger. */
const SEASON_POSTER_PX = 168;

const STATUS_LABEL: Record<ThemeSessionStatus, string> = {
  fallback: "Fallback",
  draft: "Draft",
  scheduled: "Scheduled",
  running: "Running",
  ended: "Ended",
};

function statusColor(status: ThemeSessionStatus): "green" | "blue" | "gray" | "orange" {
  if (status === "running") return "green";
  if (status === "scheduled") return "blue";
  if (status === "ended") return "orange";
  return "gray";
}

function formatWhen(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

/** datetime-local is the operator's wall clock. Store the absolute instant. */
function localInputToIso(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error("Enter a valid date and time");
  }
  return date.toISOString();
}

function SeasonPoster({
  label,
  src,
  loading = "lazy",
  onPick,
}: {
  label: string;
  src: string;
  loading?: "eager" | "lazy";
  onPick: () => void;
}) {
  return (
    <button
      type="button"
      className="season-poster-btn"
      title={src ? "Replace season poster" : "Upload season poster"}
      aria-label={
        src
          ? `Replace poster for ${label}`
          : `Upload poster for ${label}`
      }
      onClick={(event) => {
        event.stopPropagation();
        onPick();
      }}
    >
      {src ? (
        <img
          className="season-poster"
          src={src}
          alt=""
          width={SEASON_POSTER_PX}
          height={SEASON_POSTER_PX}
          decoding="async"
          loading={loading}
        />
      ) : (
        <span className="season-poster-empty">Poster</span>
      )}
    </button>
  );
}

type RosterFilter = "season" | "queue" | "waiting" | "declined" | "available";

type RosterRow = {
  key: string;
  name: string;
  modelId: string;
  email: string;
  kind: "accepted" | "invited" | "declined" | "available";
  queuePosition: number | null;
  emailSent: boolean;
  inviteId?: string;
};

const ROSTER_FILTERS: { id: RosterFilter; label: string }[] = [
  { id: "season", label: "On this season" },
  { id: "queue", label: "Queue" },
  { id: "waiting", label: "Waiting" },
  { id: "declined", label: "Declined" },
  { id: "available", label: "Not in season" },
];

function rosterFieldId(prefix: string, raw: string): string {
  return `${prefix}-${raw.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

function rosterStatus(row: RosterRow): string {
  if (row.kind === "accepted") return `Queue ${row.queuePosition ?? ""}`.trim();
  if (row.kind === "declined") return "Declined";
  if (row.kind === "available") return "Not in season";
  return row.emailSent ? "Waiting" : "Not sent";
}

function rosterStatusColor(row: RosterRow): "green" | "orange" | "gray" {
  if (row.kind === "accepted") return "green";
  if (row.kind === "invited" && !row.emailSent) return "orange";
  return "gray";
}

function RosterButton({
  type,
  verb,
  name,
  disabled,
  soft = false,
  onClick,
}: {
  type: "button" | "submit";
  verb: string;
  name: string;
  disabled: boolean;
  soft?: boolean;
  onClick?: () => void;
}) {
  return (
    <Button
      type={type}
      size="1"
      disabled={disabled}
      variant={soft ? "soft" : "solid"}
      color={soft ? "gray" : undefined}
      onClick={onClick}
    >
      {verb}
      <span className="visually-hidden"> {name}</span>
    </Button>
  );
}

function SeasonInvites({
  seasonId,
  invites,
  available,
  busy,
  onAdd,
  onRemove,
  onSend,
}: {
  seasonId: string;
  invites: SeasonInviteInfo[];
  available: SeasonInfluencerOption[];
  busy: boolean;
  onAdd: (modelId: string, email?: string) => void;
  onRemove: (inviteId: string) => void;
  onSend: (inviteId: string, email?: string) => void;
}) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState<string | null>(null);
  const [filter, setFilter] = useState<RosterFilter>("season");
  const [query, setQuery] = useState("");
  const rows: RosterRow[] = [
    ...invites.map((invite) => ({
      key: invite.id,
      name: invite.name,
      modelId: invite.model_id || "",
      email: invite.email,
      kind: invite.status,
      queuePosition: invite.queue_position ?? null,
      emailSent: invite.email_sent,
      inviteId: invite.id,
    })),
    ...available.map((person) => ({
      key: person.model_id,
      name: person.name,
      modelId: person.model_id,
      email: person.email,
      kind: "available" as const,
      queuePosition: null,
      emailSent: false,
    })),
  ];
  const counts: Record<RosterFilter, number> = {
    season: rows.filter((row) => row.kind !== "available").length,
    queue: rows.filter((row) => row.kind === "accepted").length,
    waiting: rows.filter((row) => row.kind === "invited").length,
    declined: rows.filter((row) => row.kind === "declined").length,
    available: rows.filter((row) => row.kind === "available").length,
  };
  const needle = query.trim().toLowerCase();
  const shown = rows
    .filter((row) => {
      if (needle) {
        return [row.name, row.email, row.modelId].some((value) => value.toLowerCase().includes(needle));
      }
      if (filter === "season" && row.kind === "available") return false;
      if (filter === "queue" && row.kind !== "accepted") return false;
      if (filter === "waiting" && row.kind !== "invited") return false;
      if (filter === "declined" && row.kind !== "declined") return false;
      if (filter === "available" && row.kind !== "available") return false;
      return true;
    })
    .sort((a, b) => {
      if (!needle && filter === "queue") return (a.queuePosition ?? 0) - (b.queuePosition ?? 0);
      return a.name.localeCompare(b.name);
    });
  const sharedByKey = new Map<string, string[]>();
  const byEmail = new Map<string, RosterRow[]>();
  for (const row of rows) {
    const email = row.email.trim().toLowerCase();
    if (!email) continue;
    const group = byEmail.get(email) ?? [];
    group.push(row);
    byEmail.set(email, group);
  }
  for (const group of byEmail.values()) {
    if (group.length < 2) continue;
    for (const row of group) {
      sharedByKey.set(
        row.key,
        group.filter((other) => other.key !== row.key).map((other) => other.name),
      );
    }
  }
  const valueFor = (key: string, fallback = "") =>
    Object.prototype.hasOwnProperty.call(drafts, key) ? drafts[key] : fallback;
  const setDraft = (key: string, value: string) => setDrafts((current) => ({ ...current, [key]: value }));

  return (
    <Flex direction="column" gap="3">
      <search>
        <form className="season-roster-find" aria-labelledby="season-roster-find-label" onSubmit={(event) => event.preventDefault()}>
          <label id="season-roster-find-label" htmlFor="season-roster-find">
            Find an influencer
          </label>
          <input
            id="season-roster-find"
            name="q"
            type="search"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            enterKeyHint="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </form>
      </search>
      <fieldset className="season-roster-filters">
        <legend className="visually-hidden">Show</legend>
        {ROSTER_FILTERS.map((option) => (
          <label key={option.id}>
            <input
              type="radio"
              name="season-roster-filter"
              value={option.id}
              checked={filter === option.id}
              onChange={() => setFilter(option.id)}
            />
            {option.label}
            <span className="season-roster-count">{counts[option.id]}</span>
          </label>
        ))}
      </fieldset>
      {needle ? (
        <Text size="1" color="gray">
          {shown.length} found
        </Text>
      ) : null}
      <div className="season-roster-scroll" tabIndex={0} role="region" aria-labelledby="season-roster-caption">
        <table className="season-roster">
          <caption id="season-roster-caption" className="visually-hidden">
            Influencers on this season
          </caption>
          <thead>
            <tr>
              <th scope="col">Influencer</th>
              <th scope="col">Model</th>
              <th scope="col">Email</th>
              <th scope="col">Status</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 ? (
              <tr>
                <td colSpan={5}>No influencers match.</td>
              </tr>
            ) : (
              shown.map((row) => {
                const nameId = rosterFieldId("roster-name", row.key);
                const emailId = rosterFieldId("roster-email", row.key);
                const formId = rosterFieldId("roster-form", row.key);
                const editingRow = editing === row.key;
                const address = valueFor(row.key, row.email).trim();
                const shared = sharedByKey.get(row.key) ?? [];
                const action =
                  row.kind === "available"
                    ? "Add"
                    : row.kind === "declined"
                      ? "Ask again"
                      : row.emailSent
                        ? "Send again"
                        : "Send";
                return (
                  <tr key={row.key}>
                    <th scope="row" id={nameId}>
                      {row.name}
                    </th>
                    <td>{row.modelId}</td>
                    <td>
                      {editingRow ? (
                        <>
                          <label className="visually-hidden" htmlFor={emailId}>
                            Email for {row.name}
                          </label>
                          <input
                            id={emailId}
                            name="email"
                            form={formId}
                            type="email"
                            autoComplete="off"
                            autoCorrect="off"
                            autoCapitalize="none"
                            spellCheck={false}
                            inputMode="email"
                            enterKeyHint="send"
                            required={row.kind !== "available"}
                            value={valueFor(row.key, row.email)}
                            onChange={(event) => setDraft(row.key, event.target.value)}
                          />
                        </>
                      ) : (
                        <span className="season-roster-email">
                          {row.email || "No email"}
                          {shared.length > 0 ? (
                            <span className="season-roster-shared">
                              Shared
                              <span className="visually-hidden"> with {shared.join(", ")}</span>
                            </span>
                          ) : null}
                        </span>
                      )}
                    </td>
                    <td>
                      <Badge size="1" variant="soft" color={rosterStatusColor(row)}>
                        {rosterStatus(row)}
                      </Badge>
                    </td>
                    <td className="season-roster-actions">
                      <form
                        id={formId}
                        method="post"
                        aria-labelledby={nameId}
                        action={
                          row.kind === "available"
                            ? `/api/theme-sessions/${encodeURIComponent(seasonId)}/invites`
                            : `/api/theme-sessions/${encodeURIComponent(seasonId)}/invites/${encodeURIComponent(row.inviteId || "")}/send`
                        }
                        onSubmit={(event) => {
                          event.preventDefault();
                          if (row.kind === "available") {
                            onAdd(row.modelId, address || undefined);
                          } else if (row.inviteId) {
                            onSend(row.inviteId, address || undefined);
                          }
                          setEditing(null);
                        }}
                      >
                        {row.kind === "accepted" ? null : (
                          <>
                            <RosterButton type="submit" verb={action} name={row.name} disabled={busy} />
                            <RosterButton
                              type="button"
                              verb={editingRow ? "Close email" : "Email"}
                              name={row.name}
                              disabled={busy}
                              soft
                              onClick={() => setEditing(editingRow ? null : row.key)}
                            />
                          </>
                        )}
                        {row.inviteId ? (
                          <RosterButton
                            type="button"
                            verb="Remove"
                            name={row.name}
                            disabled={busy}
                            soft
                            onClick={() => onRemove(row.inviteId || "")}
                          />
                        ) : null}
                      </form>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </Flex>
  );
}

function isoToLocalInput(value: string | null | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function SessionsPage() {
  const [sessions, setSessions] = useState<ThemeSessionInfo[]>([]);
  const [themes, setThemes] = useState<ThemeInfo[]>([]);
  const [symbolGroups, setSymbolGroups] = useState<SymbolGroupInfo[]>([]);
  const [createGroupId, setCreateGroupId] = useState(FOLLOW_DEFAULT_GROUP);
  const [selectedId, setSelectedId] = useState("default");
  const [checked, setChecked] = useState<string[]>([]);
  const [createId, setCreateId] = useState("");
  const [createLabel, setCreateLabel] = useState("");
  const [createAcronym, setCreateAcronym] = useState("");
  const [startAt, setStartAt] = useState("");
  const [endAt, setEndAt] = useState("");
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [invites, setInvites] = useState<SeasonInviteInfo[]>([]);
  const [available, setAvailable] = useState<SeasonInfluencerOption[]>([]);
  const [invitesSeasonId, setInvitesSeasonId] = useState("");
  const [invitesLoading, setInvitesLoading] = useState(false);
  const [posterPreview, setPosterPreview] = useState<Record<string, string>>({});
  const posterInputRef = useRef<HTMLInputElement>(null);
  const posterTargetRef = useRef("");
  const posterPreviewRef = useRef(posterPreview);
  posterPreviewRef.current = posterPreview;
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const errorOwnerRef = useRef<"roster" | "action" | null>(null);

  const selected = sessions.find((session) => session.id === selectedId) ?? null;
  const editing = !creating && selected != null;

  const checkedKey = useMemo(() => checked.slice().sort().join("\n"), [checked]);
  const savedKey = useMemo(
    () => (selected?.theme_ids ?? []).slice().sort().join("\n"),
    [selected],
  );
  const themesDirty = selected != null && !selected.is_default && checkedKey !== savedKey;

  const applySessions = useCallback((next: ThemeSessionInfo[], preferId?: string) => {
    setSessions(next);
    setSelectedId((current) => {
      const wanted = preferId || current;
      if (next.some((session) => session.id === wanted)) return wanted;
      return next.find((session) => session.is_running)?.id || next[0]?.id || "default";
    });
  }, []);

  const refresh = useCallback(async () => {
    const [nextSessions, nextThemes, nextGroups] = await Promise.all([
      fetchThemeSessions(),
      fetchThemes(),
      fetchSymbolGroups(),
    ]);
    setThemes(nextThemes);
    setSymbolGroups(nextGroups);
    applySessions(nextSessions);
  }, [applySessions]);

  useEffect(() => {
    refresh().catch((caught) => setError(caught instanceof Error ? caught.message : String(caught)));
  }, [refresh]);

  useEffect(() => {
    if (creating || !selected || selected.is_default) {
      setInvites([]);
      setAvailable([]);
      setInvitesSeasonId("");
      setInvitesLoading(false);
      return;
    }
    const seasonId = selected.id;
    let cancelled = false;
    setInvitesLoading(true);
    fetchSeasonRoster(seasonId)
      .then((roster: SeasonRoster) => {
        if (cancelled) return;
        clearRosterError();
        setInvites(roster.invites);
        setAvailable(roster.available);
        setInvitesSeasonId(seasonId);
      })
      .catch((caught) => {
        if (cancelled) return;
        setInvites([]);
        setAvailable([]);
        setInvitesSeasonId(seasonId);
        reportError("roster", caught instanceof Error ? caught.message : String(caught));
      })
      .finally(() => {
        if (!cancelled) setInvitesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [creating, selected]);

  useEffect(() => {
    return () => {
      for (const url of Object.values(posterPreviewRef.current)) {
        if (url.startsWith("blob:")) URL.revokeObjectURL(url);
      }
    };
  }, []);

  function posterFor(session: ThemeSessionInfo): string {
    return posterPreview[session.id] || session.poster || "";
  }

  function pickPoster(sessionId: string) {
    posterTargetRef.current = sessionId;
    posterInputRef.current?.click();
  }

  useEffect(() => {
    setChecked(selected?.theme_ids ?? []);
    setStartAt(isoToLocalInput(selected?.starts_at));
    setEndAt(isoToLocalInput(selected?.ends_at));
    if (creating || !selected) return;
    setCreateId(selected.id);
    setCreateLabel(selected.label);
    setCreateAcronym(selected.acronym ?? "");
    setCreateGroupId(
      selected.is_default
        ? selected.effective_symbol_group_id || FOLLOW_DEFAULT_GROUP
        : selected.symbol_group_id || FOLLOW_DEFAULT_GROUP,
    );
  }, [
    creating,
    selected?.id,
    selected?.label,
    selected?.acronym,
    selected?.starts_at,
    selected?.ends_at,
    selected?.theme_ids,
    selected?.symbol_group_id,
    selected?.effective_symbol_group_id,
  ]);

  const defaultGroup = symbolGroups.find((group) => group.is_default) ?? null;

  function groupLabel(groupId: string | null | undefined): string {
    if (!groupId) return defaultGroup ? `${defaultGroup.label} (game default)` : "Game default";
    return symbolGroups.find((group) => group.id === groupId)?.label ?? groupId;
  }

  function toggleTheme(themeId: string, on: boolean) {
    setChecked((current) => {
      if (on) return current.includes(themeId) ? current : [...current, themeId];
      return current.filter((id) => id !== themeId);
    });
  }

  function applySeasonRoster(seasonId: string, roster: SeasonRoster) {
    if (selectedIdRef.current !== seasonId) return;
    setInvites(roster.invites);
    setAvailable(roster.available);
    setInvitesSeasonId(seasonId);
  }

  function reportError(owner: "roster" | "action", message: string) {
    errorOwnerRef.current = owner;
    setError(message);
  }

  function clearRosterError() {
    if (errorOwnerRef.current !== "roster") return;
    errorOwnerRef.current = null;
    setError("");
  }

  async function run(action: () => Promise<void>) {
    setBusy(true);
    errorOwnerRef.current = null;
    setError("");
    try {
      await action();
    } catch (caught) {
      reportError("action", caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="dashboard-root">
      <Container size="4">
        <Flex direction="column" gap="4" py="6">
          <Flex align="center" justify="between" wrap="wrap" gap="3">
            <Box>
              <Text className="eyebrow" size="2">
                Sugar Scratchie
              </Text>
              <Heading size="7">Seasons</Heading>
              <Text color="gray" size="2">
                Default is the normal theme list. A season replaces it only between its start
                and end, and it also swaps the symbol pack. Outside those times, players see
                Default again.
              </Text>
            </Box>
            <Flex gap="2" wrap="wrap">
              <Button color="gray" variant="soft" onClick={() => refresh().catch((caught) => setError(String(caught)))}>
                <LoaderCircle {...iconProps} />
                Refresh
              </Button>
            </Flex>
          </Flex>

          {error ? (
            <Callout.Root color="red" role="alert">
              <Callout.Icon>
                <AlertTriangle {...iconProps} />
              </Callout.Icon>
              <Callout.Text>{error}</Callout.Text>
            </Callout.Root>
          ) : null}

          <Grid columns={{ initial: "1", md: "2" }} gap="4">
            <Card>
              <Heading as="h2" size="4" mb="3">
                {editing ? "Update season" : "Add season"}
              </Heading>
              <Flex direction="column" gap="2">
                <label>
                  <Text as="div" mb="1" size="1" weight="medium" color="gray">
                    Id
                  </Text>
                  <TextField.Root
                    value={createId}
                    placeholder="summer"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    disabled={Boolean(editing && selected?.is_default)}
                    onChange={(event) => setCreateId(event.target.value)}
                  />
                </label>
                <label>
                  <Text as="div" mb="1" size="1" weight="medium" color="gray">
                    Name
                  </Text>
                  <TextField.Root
                    value={createLabel}
                    placeholder="Summer"
                    onChange={(event) => setCreateLabel(event.target.value)}
                  />
                </label>
                <label>
                  <Text as="div" mb="1" size="1" weight="medium" color="gray">
                    Acronym
                  </Text>
                  <TextField.Root
                    value={createAcronym}
                    placeholder="SM"
                    maxLength={2}
                    autoCapitalize="characters"
                    autoCorrect="off"
                    spellCheck={false}
                    onChange={(event) =>
                      setCreateAcronym(
                        event.target.value.replace(/[^A-Za-z]/g, "").toUpperCase().slice(0, 2),
                      )
                    }
                  />
                </label>
                <label>
                  <Text as="div" mb="1" size="1" weight="medium" color="gray">
                    Symbol group
                  </Text>
                  <Select.Root
                    value={createGroupId}
                    disabled={busy || symbolGroups.length === 0}
                    onValueChange={setCreateGroupId}
                  >
                    <Select.Trigger style={{ width: "100%" }} aria-label="Symbol group" />
                    <Select.Content>
                      {editing && selected?.is_default ? null : (
                        <Select.Item value={FOLLOW_DEFAULT_GROUP}>
                          {defaultGroup ? `${defaultGroup.label} (game default)` : "Game default"}
                        </Select.Item>
                      )}
                      {symbolGroups.map((group) => (
                        <Select.Item key={group.id} value={group.id}>
                          {group.label}
                        </Select.Item>
                      ))}
                    </Select.Content>
                  </Select.Root>
                  <Text as="div" mt="1" size="1" color="gray">
                    Players get this symbol pack while the season is live.
                    {editing && selected?.is_default ? " Default also sets the game default pack." : ""}
                  </Text>
                </label>
                <Button
                  disabled={busy}
                  onClick={() =>
                    run(async () => {
                      const id = createId.trim().toLowerCase();
                      const label = createLabel.trim();
                      const acronym = createAcronym.trim();
                      const keepingDefault = Boolean(editing && selected?.is_default);
                      if (!keepingDefault && (!SESSION_ID_PATTERN.test(id) || id === "default")) {
                        throw new Error(
                          "Id must start with a letter and use only lowercase letters, numbers, and underscores.",
                        );
                      }
                      if (!label) throw new Error("Name is required.");
                      if (!ACRONYM_PATTERN.test(acronym)) {
                        throw new Error("Acronym must be 2 letters.");
                      }
                      const symbolGroupId = createGroupId === FOLLOW_DEFAULT_GROUP ? null : createGroupId;
                      if (editing && selected) {
                        const updated = await updateThemeSession(selected.id, {
                          id: selected.is_default ? "default" : id,
                          label,
                          acronym,
                          symbol_group_id: symbolGroupId,
                        });
                        const [next, nextGroups] = await Promise.all([
                          fetchThemeSessions(),
                          fetchSymbolGroups(),
                        ]);
                        setSymbolGroups(nextGroups);
                        applySessions(next, updated.id);
                        return;
                      }
                      const created = await createThemeSession(id, label, acronym, symbolGroupId);
                      setCreating(false);
                      const next = await fetchThemeSessions();
                      applySessions(next, created.id);
                    })
                  }
                >
                  {editing ? "Update season" : "Create season"}
                </Button>
              </Flex>
            </Card>

            <Card>
              <Flex align="center" justify="between" mb="1">
                <Heading as="h2" size="4">
                  All seasons
                </Heading>
                <Button
                  variant="soft"
                  disabled={busy}
                  onClick={() => {
                    setCreating(true);
                    setSelectedId("");
                    setCreateId("");
                    setCreateLabel("");
                    setCreateAcronym("");
                    setCreateGroupId(FOLLOW_DEFAULT_GROUP);
                  }}
                >
                  New season
                </Button>
              </Flex>
              <Text as="p" color="gray" size="1" mb="3">
                Poster is 168 × 168. Click it to upload. The image is saved on the season.
              </Text>
              {sessions.length === 0 ? (
                <Text color="gray" size="2">
                  Loading seasons…
                </Text>
              ) : (
                <div className="season-list">
                  {sessions.map((session, index) => (
                    <div
                      key={session.id}
                      className={session.id === selectedId && !creating ? "season-row is-selected" : "season-row"}
                    >
                      <SeasonPoster
                        label={session.label}
                        src={posterFor(session)}
                        loading={index === 0 ? "eager" : "lazy"}
                        onPick={() => pickPoster(session.id)}
                      />
                      <button
                        type="button"
                        className="season-row-main"
                        aria-current={session.id === selectedId && !creating ? "true" : undefined}
                        onClick={() => {
                          setSelectedId(session.id);
                        }}
                      >
                        <span className="season-row-copy">
                          <span className="season-row-title">
                            {session.acronym ? (
                              <Code size="2" variant="soft" color="gray">
                                {session.acronym}
                              </Code>
                            ) : null}
                            <span>{session.label}</span>
                          </span>
                          <Text size="1" color="gray">
                            {groupLabel(session.effective_symbol_group_id)}
                          </Text>
                        </span>
                        <Badge color={statusColor(session.status)} variant="soft">
                          {session.is_running ? "Live" : STATUS_LABEL[session.status]}
                        </Badge>
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          </Grid>

          {selected ? (
            <Card>
              <Flex align="center" justify="between" wrap="wrap" gap="3" mb="3">
                <Box>
                  <Flex align="center" gap="2">
                    <Heading as="h2" size="4">
                      {selected.label}
                    </Heading>
                    {selected.acronym ? (
                      <Code size="3" variant="soft">
                        {selected.acronym}
                      </Code>
                    ) : null}
                  </Flex>
                  <Text color="gray" size="2">
                    {selected.is_default
                      ? "All themes, as usual. This is what players see outside any season dates."
                      : `Id ${selected.id} · Start ${formatWhen(selected.starts_at)} · End ${formatWhen(selected.ends_at)}`}
                  </Text>
                </Box>
                <Flex align="center" gap="2">
                  {selected.poster ? (
                    <Button
                      color="gray"
                      variant="soft"
                      disabled={busy}
                      onClick={() =>
                        run(async () => {
                          const updated = await deleteThemeSessionPoster(selected.id);
                          setSessions((current) =>
                            current.map((session) => (session.id === updated.id ? updated : session)),
                          );
                        })
                      }
                    >
                      Clear poster
                    </Button>
                  ) : null}
                  <Badge color={statusColor(selected.status)}>{STATUS_LABEL[selected.status]}</Badge>
                </Flex>
              </Flex>

              {selected.is_default ? (
                <Text size="2">All themes. No dates. Players see this whenever no season is inside its start and end.</Text>
              ) : (
                <Flex direction="column" gap="4">
                  <Box>
                    <Heading as="h3" size="3" mb="2">
                      Themes in this season
                    </Heading>
                    {themes.length === 0 ? (
                      <Text color="gray" size="2">
                        No themes yet. Create them on the Themes page.
                      </Text>
                    ) : (
                      <Flex direction="column" gap="2">
                        {themes.map((theme) => (
                          <Text as="label" key={theme.id} size="2">
                            <Flex align="center" gap="2">
                              <Checkbox
                                checked={checked.includes(theme.id)}
                                disabled={busy}
                                onCheckedChange={(value) => toggleTheme(theme.id, value === true)}
                              />
                              {theme.label}
                            </Flex>
                          </Text>
                        ))}
                      </Flex>
                    )}
                    <Button
                      mt="3"
                      disabled={busy || !themesDirty}
                      onClick={() =>
                        run(async () => {
                          const updated = await setThemeSessionThemes(selected.id, checked);
                          setSessions((current) =>
                            current.map((session) => (session.id === updated.id ? updated : session)),
                          );
                        })
                      }
                    >
                      Save themes
                    </Button>
                  </Box>

                  <Box>
                    <Heading as="h3" size="3" mb="2" id="season-roster-heading">
                      Influencers
                    </Heading>
                    <Text as="p" color="gray" size="2" mb="2">
                      Search the roster, then add, email, or remove one person.
                      Yes puts them in the queue, in the order they accept.
                    </Text>
                    {invitesLoading || invitesSeasonId !== selected.id ? (
                      <Text color="gray" size="2">
                        Loading influencers…
                      </Text>
                    ) : (
                      <SeasonInvites
                        seasonId={selected.id}
                        invites={invites}
                        available={available}
                        busy={busy}
                        onAdd={(modelId, email) =>
                          run(async () => {
                            const seasonId = selected.id;
                            const roster = await addSeasonInfluencer(seasonId, modelId, email);
                            applySeasonRoster(seasonId, roster);
                          })
                        }
                        onRemove={(inviteId) =>
                          run(async () => {
                            const seasonId = selected.id;
                            const roster = await removeSeasonInfluencer(seasonId, inviteId);
                            applySeasonRoster(seasonId, roster);
                          })
                        }
                        onSend={(inviteId, email) =>
                          run(async () => {
                            const seasonId = selected.id;
                            const roster = await sendSeasonInfluencer(seasonId, inviteId, email);
                            applySeasonRoster(seasonId, roster);
                          })
                        }
                      />
                    )}
                  </Box>

                  <Box>
                    <Heading as="h3" size="3" mb="2">
                      Dates
                    </Heading>
                    <Text as="p" color="gray" size="2" mb="2">
                      Players see this season’s themes from the start until the end. Outside those
                      times, they see Default.
                    </Text>
                    <Flex align="end" gap="2" wrap="wrap">
                      <label>
                        <Text as="div" mb="1" size="1" weight="medium" color="gray">
                          Start
                        </Text>
                        <TextField.Root
                          type="datetime-local"
                          value={startAt}
                          onChange={(event) => setStartAt(event.target.value)}
                        />
                      </label>
                      <label>
                        <Text as="div" mb="1" size="1" weight="medium" color="gray">
                          End
                        </Text>
                        <TextField.Root
                          type="datetime-local"
                          value={endAt}
                          onChange={(event) => setEndAt(event.target.value)}
                        />
                      </label>
                      <Button
                        disabled={busy || !startAt.trim() || !endAt.trim() || checked.length === 0 || themesDirty}
                        onClick={() =>
                          run(async () => {
                            const next = await setThemeSessionWindow(
                              selected.id,
                              localInputToIso(startAt.trim()),
                              localInputToIso(endAt.trim()),
                            );
                            applySessions(next, selected.id);
                          })
                        }
                      >
                        Save dates
                      </Button>
                    </Flex>
                  </Box>

                  {selected.status !== "running" ? (
                    <Button
                      color="red"
                      variant="soft"
                      disabled={busy}
                      onClick={() =>
                        run(async () => {
                          if (!window.confirm(`Delete season “${selected.label}”?`)) return;
                          const next = await deleteThemeSession(selected.id);
                          applySessions(next, "default");
                        })
                      }
                    >
                      <Trash2 {...iconProps} />
                      Delete season
                    </Button>
                  ) : null}
                </Flex>
              )}
            </Card>
          ) : null}
          <input
            ref={posterInputRef}
            className="season-poster-input"
            type="file"
            accept="image/*"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              const sessionId = posterTargetRef.current;
              if (!file || !sessionId) return;
              if (file.type && !file.type.startsWith("image/")) return;
              const preview = URL.createObjectURL(file);
              setPosterPreview((current) => {
                const previous = current[sessionId];
                if (previous?.startsWith("blob:")) URL.revokeObjectURL(previous);
                return { ...current, [sessionId]: preview };
              });
              void run(async () => {
                try {
                  const updated = await uploadThemeSessionPoster(sessionId, file);
                  setSessions((current) =>
                    current.map((session) => (session.id === updated.id ? updated : session)),
                  );
                } finally {
                  URL.revokeObjectURL(preview);
                  setPosterPreview((current) => {
                    if (current[sessionId] !== preview) return current;
                    const next = { ...current };
                    delete next[sessionId];
                    return next;
                  });
                }
              });
            }}
          />
        </Flex>
      </Container>
    </main>
  );
}
