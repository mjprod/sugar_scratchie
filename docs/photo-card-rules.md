# Photo card rules

A photo card is a still scratch-and-match. You scratch the clothes off a photo, find every hidden symbol, and the matches against a 6-symbol foil bar pay diamonds.

## Getting a card

Each motion card owns up to **10 photo slots**, named `{motionId}_slot_01` through `_slot_10`. Collection shows those slots under the motion card. An unowned slot stays locked.

Playing one from Collection opens `/photo-scratch?card=…`. That play is the scratch itself. It does not bank diamonds.

Diamonds are banked only in a game hand: `/photo-scratch?game=1` while the session phase is `photo`. That hand is the list of photo ids the session already won. A practice card in that hand pays **0**.

Motion wins no longer add photo cards. They pay coins and diamonds directly. The Game hub line “match symbols for photocard prizes, then scratch photos for diamonds” is leftover copy. A photo hand still runs only when the session already has won photo ids.

## A card

Three stills, one static mesh:

- Background
- Bikini (what the scratch reveals)
- Clothes (the layer you scratch)

New cards place **16 symbol points** on the clothes, in garment UV, so each symbol stays on the fabric. A card published earlier can have **12–15** points and still runs a hunt. Fewer than 12 points is an unfinished mesh: no hunt starts.

The round rolls two sets from the ready catalog (slots 01–16; a slot with no animation is skipped):

- **6 symbols** on the top foil bar
- **One symbol on each body point** (16 on a current card)

The same symbol may repeat. A match is pair-off: each of the 6 bar symbols consumes one body symbol of that type. Extra copies on the body do not create extra matches, so a card has at most 6 matches.

## How a turn plays

The theme intro plays once per theme, then the foil bar sits in the center. The coach says “Scratch the foil to reveal.” The body stays locked until that bar is open.

There is no 3-2-1. When the bar is fully scratched it docks, and body scratching unlocks after **720ms**.

Scratching is in UV space. A body symbol appears only when the scratch map at that point is about **55%** clear, so a nearby stroke does not pop an icon that is still under clothes. A find that claims a bar slot flies up to that slot and plays a note. The coach then reads “N of 16 found — keep scratching.”

The card does not end when the clothes are merely open. It ends when **every** body symbol is found and the garment coverage is cleared: about **70%** by hand, or **100%** if auto-scratch finishes it. Auto-scratch stays locked until the hunt is done; its label is “Find all N matches first — auto scratch finishes the reveal.”

The bar then showcases the matches, and the next card in the hand loads. When the hand is empty, the photo phase ends and play returns to `/game`.

A card with no symbol points uses the old rule: if any rolled symbol appears **3** times, that card is a win.

## Scoring

Diamonds come from how many of the 6 bar symbols found a partner.

| Matches | Diamonds |
| --- | --- |
| 0–2 | 0 |
| 3 | 1 |
| 4 | 2 |
| 5 | 3 |
| 6 | 5 |

Three matches is the smallest win. The result line is “You won N diamonds,” or “No win.” Those diamonds sit on the session (`diamondTotal` and `photoDiamondTotal`) and move to the wallet once, when the hand settles. On a pack-linked hand, only the photo-hand diamonds are applied there. The motion rewards were already paid.
