import { Images, Play, Shirt, Sparkles, UserRound } from "lucide-react";
import { Card, Flex, Heading, Text } from "@radix-ui/themes";
import { hrefWithModel, readCurrentModelId } from "../shared/currentModel";
import { VideoFlowShell } from "./VideoFlowShell";
import { useVideoFlowState } from "./useVideoFlowState";
import { iconProps } from "./ui";

export function VideoFlowHubPage() {
  const { flow, activeProjectId } = useVideoFlowState();
  const pictureHref = hrefWithModel("/dashboard/picture-flow", readCurrentModelId());

  return (
    <VideoFlowShell
      active="hub"
      subtitle="Motion and photo are separate flows. Pick one below."
      title="Overview"
    >
      <Flex direction="column" gap="4">
        <Text color="gray" size="3">
          Motion pipeline: <strong>{flow.label}</strong> ({flow.pipeline.length} steps)
          {activeProjectId ? (
            <>
              {" "}
              · last motion card: <strong>{activeProjectId}</strong>
            </>
          ) : null}
        </Text>
        <div className="video-flow-hub-grid">
          <Card asChild className="video-flow-hub-card video-flow-hub-card--primary">
            <a href="/dashboard/models">
              <Flex direction="column" gap="3" p="2">
                <UserRound {...iconProps} size={28} />
                <Heading size="5">Models</Heading>
                <Text color="gray" size="2">
                  Girls own motion cards and photo cards. Edit opens the matching flow.
                </Text>
              </Flex>
            </a>
          </Card>
          <Card asChild className="video-flow-hub-card">
            <a href="/dashboard/video-flow/lite">
              <Flex direction="column" gap="3" p="2">
                <Sparkles {...iconProps} size={28} />
                <Heading size="5">Lite</Heading>
                <Text color="gray" size="2">
                  Motion: drop a photo and press Run. Prompts stay on Run flow.
                </Text>
              </Flex>
            </a>
          </Card>
          <Card asChild className="video-flow-hub-card">
            <a href="/leo-ui">
              <Flex direction="column" gap="3" p="2">
                <Sparkles {...iconProps} size={28} />
                <Heading size="5">LeoUI</Heading>
                <Text color="gray" size="2">
                  Motion: app-style creator (GSAP). Same pipeline as Lite.
                </Text>
              </Flex>
            </a>
          </Card>
          <Card asChild className="video-flow-hub-card">
            <a
              href={
                activeProjectId
                  ? `/dashboard/video-flow/run?card=${encodeURIComponent(activeProjectId)}`
                  : "/dashboard/video-flow/run"
              }
            >
              <Flex direction="column" gap="3" p="2">
                <Play {...iconProps} size={28} />
                <Heading size="5">Run flow</Heading>
                <Text color="gray" size="2">
                  Motion: step-by-step clips, approvals, mesh, and delivery for one card.
                </Text>
              </Flex>
            </a>
          </Card>
          <Card asChild className="video-flow-hub-card">
            <a href={pictureHref}>
              <Flex direction="column" gap="3" p="2">
                <Images {...iconProps} size={28} />
                <Heading size="5">Picture</Heading>
                <Text color="gray" size="2">
                  Photo cards: open a model’s Photos, then edit one card in Picture Flow.
                </Text>
              </Flex>
            </a>
          </Card>
          <Card asChild className="video-flow-hub-card">
            <a href="/dashboard/video-flow/dress">
              <Flex direction="column" gap="3" p="2">
                <Shirt {...iconProps} size={28} />
                <Heading size="5">Dress</Heading>
                <Text color="gray" size="2">
                  Stills for one girl. Bikini and cosplay save into her gallery.
                </Text>
              </Flex>
            </a>
          </Card>
        </div>
      </Flex>
    </VideoFlowShell>
  );
}
