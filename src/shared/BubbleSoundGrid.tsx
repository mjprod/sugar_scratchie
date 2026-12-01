import { Play, Upload } from "lucide-react";
import { Box, Button, Flex, Heading, Text } from "@radix-ui/themes";

import { playBubbleSound, type BubbleSoundGroup, type BubbleSoundInfo } from "./bubbleSounds";

const iconProps = { size: 14, strokeWidth: 2 } as const;

const GROUPS: { id: BubbleSoundGroup; title: string; hint: string }[] = [
  {
    id: "scale",
    title: "Right taps",
    hint: "Each correct bubble plays the next note. After the last one it holds.",
  },
  {
    id: "wrong",
    title: "Wrong taps",
    hint: "One of these plays at random, so a miss never sounds the same twice in a row.",
  },
  {
    id: "moan",
    title: "Pop moans",
    hint: "On notes 4, 6, and 8 a right tap plays one of these takes instead of the plain note.",
  },
  {
    id: "combo",
    title: "Combo moans",
    hint: "Plays on top of the last tap of a set of three: the 2nd set is a combo, the 3rd a nice combo, the 4th on an ultra combo.",
  },
];

type BubbleSoundGridProps = {
  sounds: BubbleSoundInfo[];
  busy?: boolean;
  onReplace: (slot: string, file: File) => void;
};

export function BubbleSoundGrid({ sounds, busy = false, onReplace }: BubbleSoundGridProps) {
  return (
    <Flex direction="column" gap="4">
      {GROUPS.map((group) => {
        const entries = sounds.filter((sound) => sound.group === group.id);
        if (entries.length === 0) return null;
        return (
          <Box key={group.id}>
            <Heading size="3">{group.title}</Heading>
            <Text size="1" color="gray" as="p" mb="2">
              {group.hint}
            </Text>
            <Flex gap="3" wrap="wrap">
              {entries.map((sound) => {
                const inputId = `bubble-sound-${sound.slot}`;
                return (
                  <Box key={sound.slot} style={{ width: 112 }}>
                    <label htmlFor={inputId}>
                      <Text size="1" weight="medium" as="div" mb="1">
                        {sound.label}
                      </Text>
                    </label>
                    <Flex direction="column" gap="1">
                      <Button
                        type="button"
                        size="1"
                        variant="soft"
                        color="gray"
                        disabled={!sound.ready || !sound.src}
                        aria-label={`Play ${sound.label}`}
                        onClick={() => playBubbleSound(sound.src)}
                      >
                        <Play {...iconProps} />
                        {sound.ready ? "Play" : "Missing"}
                      </Button>
                      <input
                        id={inputId}
                        type="file"
                        accept=".mp3,audio/mpeg"
                        hidden
                        disabled={busy}
                        onChange={(event) => {
                          const file = event.target.files?.[0];
                          event.target.value = "";
                          if (file) onReplace(sound.slot, file);
                        }}
                      />
                      <Button
                        type="button"
                        size="1"
                        variant="soft"
                        disabled={busy}
                        onClick={() => document.getElementById(inputId)?.click()}
                      >
                        <Upload {...iconProps} />
                        Replace
                      </Button>
                    </Flex>
                  </Box>
                );
              })}
            </Flex>
          </Box>
        );
      })}
    </Flex>
  );
}
