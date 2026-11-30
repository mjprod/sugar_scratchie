import { DotLottieReact } from "@lottiefiles/dotlottie-react";
import { Upload } from "lucide-react";
import { Box, Button, Flex, Text } from "@radix-ui/themes";

import type { BubbleSlotInfo } from "./symbols";

const iconProps = { size: 14, strokeWidth: 2 } as const;

type BubbleSlotGridProps = {
  slots: BubbleSlotInfo[];
  idPrefix: string;
  busy?: boolean;
  /** When false the files are shown but Replace is hidden (a reused pack). */
  canReplace?: boolean;
  onReplace: (slot: string, file: File) => void;
};

/** Six bubble previews. Each file input is named by the slot label above it. */
export function BubbleSlotGrid({
  slots,
  idPrefix,
  busy = false,
  canReplace = true,
  onReplace,
}: BubbleSlotGridProps) {
  return (
    <Flex gap="3" wrap="wrap">
      {slots.map((slot) => {
        const inputId = `${idPrefix}-${slot.slot}`;
        return (
          <Box key={slot.slot} style={{ width: 112 }}>
            <label htmlFor={canReplace ? inputId : undefined}>
              <Text size="1" weight="medium" as="div" mb="1">
                {slot.label}
              </Text>
            </label>
            <Flex
              align="center"
              justify="center"
              mb="2"
              style={{
                height: 88,
                background: "var(--gray-2)",
                borderRadius: "var(--radius-3)",
              }}
            >
              {slot.ready && slot.src ? (
                <DotLottieReact
                  key={`${slot.src}`}
                  src={slot.src}
                  autoplay
                  loop
                  aria-label={slot.label}
                  style={{ width: 72, height: 72 }}
                />
              ) : (
                <Text size="1" color="gray">
                  Not ready
                </Text>
              )}
            </Flex>
            {canReplace ? (
              <>
                <input
                  id={inputId}
                  type="file"
                  accept=".json,application/json"
                  hidden
                  disabled={busy}
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = "";
                    if (file) onReplace(slot.slot, file);
                  }}
                />
                <Button
                  type="button"
                  size="1"
                  variant="soft"
                  disabled={busy}
                  style={{ width: "100%" }}
                  onClick={() => document.getElementById(inputId)?.click()}
                >
                  <Upload {...iconProps} />
                  Replace
                </Button>
              </>
            ) : null}
          </Box>
        );
      })}
    </Flex>
  );
}
