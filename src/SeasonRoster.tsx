import { Badge, Button, Flex, Text } from "@radix-ui/themes";
import { useId, useState } from "react";
import { hrefWithModel, writeCurrentModelId } from "./shared/currentModel";
import type { SeasonInfluencerOption, SeasonInviteInfo } from "./shared/themeSessions";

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

const FLOW_CALLS = [
  { label: "Run", path: "/dashboard/video-flow/run" },
  { label: "Lite", path: "/dashboard/video-flow/lite" },
  { label: "LeoUI", path: "/leo-ui" },
  { label: "Dress", path: "/dashboard/video-flow/dress" },
] as const;

function FlowCalls({ modelId, name }: { modelId: string; name: string }) {
  return (
    <nav className="video-flow-nav season-roster-flows" aria-label={`Open a flow for ${name}`}>
      {FLOW_CALLS.map((call) => (
        <a
          key={call.path}
          href={hrefWithModel(call.path, modelId)}
          onClick={() => writeCurrentModelId(modelId)}
        >
          {call.label}
          <span className="visually-hidden"> for {name}</span>
        </a>
      ))}
    </nav>
  );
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

export function SeasonRosterPanel({
  seasonId,
  invites,
  available,
  busy,
  canRemove = true,
  onAdd,
  onRemove,
  onSend,
}: {
  seasonId: string;
  invites: SeasonInviteInfo[];
  available: SeasonInfluencerOption[];
  busy: boolean;
  canRemove?: boolean;
  onAdd: (modelId: string, email?: string) => void;
  onRemove?: (inviteId: string) => void;
  onSend: (inviteId: string, email?: string) => void;
}) {
  const baseId = useId().replace(/:/g, "");
  const findId = `${baseId}-find`;
  const findLabelId = `${baseId}-find-label`;
  const captionId = `${baseId}-caption`;
  const filterName = `${baseId}-filter`;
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
        <form className="season-roster-find" aria-labelledby={findLabelId} onSubmit={(event) => event.preventDefault()}>
          <label id={findLabelId} htmlFor={findId}>
            Find an influencer
          </label>
          <input
            id={findId}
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
              name={filterName}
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
      <div className="season-roster-scroll" tabIndex={0} role="region" aria-labelledby={captionId}>
        <table className="season-roster">
          <caption id={captionId} className="visually-hidden">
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
                const nameId = rosterFieldId(`${baseId}-name`, row.key);
                const emailId = rosterFieldId(`${baseId}-email`, row.key);
                const formId = rosterFieldId(`${baseId}-form`, row.key);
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
                        {row.modelId ? <FlowCalls modelId={row.modelId} name={row.name} /> : null}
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
                        {canRemove && row.inviteId ? (
                          <RosterButton
                            type="button"
                            verb="Remove"
                            name={row.name}
                            disabled={busy}
                            soft
                            onClick={() => onRemove?.(row.inviteId || "")}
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
