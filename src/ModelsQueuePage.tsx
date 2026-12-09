import { AlertTriangle, LoaderCircle } from "lucide-react";
import { Box, Button, Callout, Container, Flex, Heading, Text } from "@radix-ui/themes";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { pickQueueSeason } from "./modelQueue";
import { SeasonRosterPanel } from "./SeasonRoster";
import { fetchModels, uploadModelMainPicture } from "./shared/models";
import {
  addSeasonInfluencer,
  fetchSeasonRoster,
  fetchThemeSessions,
  sendSeasonInfluencer,
  type SeasonInfluencerOption,
  type SeasonInviteInfo,
  type ThemeSessionInfo,
} from "./shared/themeSessions";

const iconProps = { size: 16, strokeWidth: 2 } as const;

function requestedSeason(): string {
  return new URLSearchParams(window.location.search).get("season")?.trim() ?? "";
}

export function ModelsQueuePage() {
  const seasonSelectId = useId();
  const [sessions, setSessions] = useState<ThemeSessionInfo[]>([]);
  const [seasonId, setSeasonId] = useState("");
  const [invites, setInvites] = useState<SeasonInviteInfo[]>([]);
  const [available, setAvailable] = useState<SeasonInfluencerOption[]>([]);
  const [loadedSeasonId, setLoadedSeasonId] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [mainPictures, setMainPictures] = useState<Record<string, string>>({});
  const rosterTicket = useRef(0);

  const customSeasons = sessions.filter((session) => !session.is_default);
  const season = customSeasons.find((session) => session.id === seasonId) ?? null;

  const applyRoster = useCallback((nextSeasonId: string, roster: { invites: SeasonInviteInfo[]; available: SeasonInfluencerOption[] }) => {
    setInvites(roster.invites);
    setAvailable(roster.available);
    setLoadedSeasonId(nextSeasonId);
  }, []);

  const loadRoster = useCallback(
    async (nextSeasonId: string) => {
      const ticket = rosterTicket.current + 1;
      rosterTicket.current = ticket;
      const roster = await fetchSeasonRoster(nextSeasonId);
      if (rosterTicket.current !== ticket) return;
      applyRoster(nextSeasonId, roster);
    },
    [applyRoster],
  );

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    Promise.all([fetchThemeSessions(), fetchModels()])
      .then(async ([nextSessions, models]) => {
        if (cancelled) return;
        setMainPictures(
          Object.fromEntries(models.map((model) => [model.id, model.mainPictureUrl?.trim() || ""])),
        );
        setSessions(nextSessions);
        const nextId = pickQueueSeason(nextSessions, requestedSeason());
        setSeasonId(nextId);
        if (!nextId) {
          applyRoster("", { invites: [], available: [] });
          return;
        }
        await loadRoster(nextId);
      })
      .catch((caught) => {
        if (cancelled) return;
        setError(caught instanceof Error ? caught.message : String(caught));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      rosterTicket.current += 1;
    };
  }, [applyRoster, loadRoster]);

  function rememberSeason(nextId: string) {
    const url = new URL(window.location.href);
    if (nextId) url.searchParams.set("season", nextId);
    else url.searchParams.delete("season");
    const next = `${url.pathname}${url.search}`;
    const current = `${window.location.pathname}${window.location.search}`;
    if (next !== current) window.history.replaceState(null, "", next);
    setSeasonId(nextId);
  }

  async function chooseSeason(nextId: string) {
    rememberSeason(nextId);
    if (!nextId) return;
    setBusy(true);
    setError("");
    try {
      await loadRoster(nextId);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  const rosterReady = Boolean(season) && loadedSeasonId === seasonId && !loading;
  const rosterFailed = Boolean(error) && !loading && !busy && !rosterReady;

  return (
    <main className="dashboard-root">
      <Container size="4">
        <Flex direction="column" gap="4" py="6">
          <Flex align="end" justify="between" wrap="wrap" gap="3">
            <Box>
              <Text className="eyebrow" size="2">
                Sugar Scratchie
              </Text>
              <Heading size="7">Models queue</Heading>
              <Text color="gray" size="2">
                People who accept a season take the next place in line.
              </Text>
            </Box>
            <Flex align="end" gap="2" wrap="wrap">
              {customSeasons.length > 1 ? (
                <label htmlFor={seasonSelectId}>
                  <Text as="div" mb="1" size="1" weight="medium" color="gray">
                    Season
                  </Text>
                  <select
                    id={seasonSelectId}
                    className="model-queue-season"
                    value={seasonId}
                    disabled={busy || loading}
                    onChange={(event) => void chooseSeason(event.target.value)}
                  >
                    {customSeasons.map((entry) => (
                      <option key={entry.id} value={entry.id}>
                        {entry.label}
                        {entry.is_running ? " (live)" : ""}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              <Button
                color="gray"
                variant="soft"
                disabled={busy || loading || !seasonId}
                onClick={() => {
                  if (!seasonId) return;
                  void run(() => loadRoster(seasonId));
                }}
              >
                <LoaderCircle {...iconProps} />
                Refresh
              </Button>
            </Flex>
          </Flex>

          {error ? (
            <Callout.Root color="red">
              <Callout.Icon>
                <AlertTriangle {...iconProps} />
              </Callout.Icon>
              <Callout.Text>{error}</Callout.Text>
            </Callout.Root>
          ) : null}

          {loading ? (
            <Text color="gray" size="2">
              Loading the queue…
            </Text>
          ) : !season ? (
            error ? null : (
              <Text color="gray" size="2">
                No season yet. Create one on <a href="/dashboard/seasons">Seasons</a>, then add
                influencers here.
              </Text>
            )
          ) : (
            <>
              {customSeasons.length === 1 ? (
                <Text color="gray" size="2">
                  {season.label}
                  {season.is_running ? " · Live" : ""}
                </Text>
              ) : null}
              {rosterReady ? (
                <SeasonRosterPanel
                  seasonId={season.id}
                  invites={invites}
                  available={available}
                  busy={busy}
                  canRemove={false}
                  queueOnly
                  mainPictures={mainPictures}
                  onUploadMainPicture={async (modelId, file) => {
                    const updated = await uploadModelMainPicture(modelId, file);
                    setMainPictures((current) => ({
                      ...current,
                      [modelId]: updated.mainPictureUrl?.trim() || "",
                    }));
                  }}
                  onAdd={(modelId, email) =>
                    void run(async () => {
                      applyRoster(season.id, await addSeasonInfluencer(season.id, modelId, email));
                    })
                  }
                  onSend={async (inviteId, email) => {
                    applyRoster(season.id, await sendSeasonInfluencer(season.id, inviteId, email));
                  }}
                />
              ) : rosterFailed ? null : (
                <Text color="gray" size="2">
                  Loading influencers…
                </Text>
              )}
            </>
          )}
        </Flex>
      </Container>
    </main>
  );
}
