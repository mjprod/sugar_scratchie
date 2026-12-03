# Photo card rules

A photo card is a still scratch. You scratch the clothes off a photo, find every symbol, then tap each colored set in order. Diamonds come from how many color sets you finish.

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

The round places symbols from the ready catalog (slots 01–16; a slot with no animation is skipped). Each symbol type appears **1, 2, or 3** times.

- **3 copies** share one bubble color. The first triple on the body is Blue, then Green, Pink, Orange, then the palette wraps. A repeated color is still its own set.
- **1 or 2 copies** stay bare. They do not get a bubble.

## How a turn plays

The theme intro plays once per theme. After it, the body is scratchable. The coach says “Match the symbols on her,” then “N of 16 found — keep scratching.”

Scratching is in UV space. A body symbol appears only when the scratch map at that point is about **55%** clear, so a nearby stroke does not pop an icon that is still under clothes. The symbol stays bare while you scratch. When the scratch is finished — every symbol found and the clothes cleared — a color bubble lands on each triple. Symbols that appear once or twice stay as the icon. The theme’s bubble set is the one resolved for that card’s theme.

Points are the taps, not the scratch. Nothing marks which bubble comes next. After the bubbles are on the symbols, keep tapping the same color. A tap on a different color plays Pop error and then that bubble disappears for good. Its set can no longer finish, so the remaining copies of that set pop too if tapped. The round ends once every set is finished or lost, and only finished sets count toward the prize. A tap that counts plays the After click lottie when that file is in the set.

Tap sounds (Symbols page, “Tap sounds”): each tap that counts plays the next note of a 12-note scale and the last note holds. The counter restarts with the photo round. On notes 4, 6, and 8 the tap plays a random pop-moan take instead of the plain note. Finishing a set of three adds a combo moan on top of that last tap: the 2nd finished set plays Combo, the 3rd Nice Combo, and the 4th and later Ultra Combo. The 1st set has no combo. A wrong tap plays Ouch 1 or Ouch 2 at random (never the same one twice in a row) and does not advance the scale. The Game sounds switch mutes all of it.

The clothes can clear while color sets are still open. The card stays, and the coach says “Tap the same color.” It advances only when the garment is clear, every symbol is found, and every color set is finished. A card with no triples resolves as soon as the garment and the hunt are done.

Auto-scratch stays locked until the hunt is done; its label is “Find all N matches first — auto scratch finishes the reveal.”

The next card in the hand loads. When the hand is empty, the photo phase ends and play returns to `/game`.

A card with no symbol points uses the old rule: if any rolled symbol appears **3** times, that card is a win.

## Scoring

Diamonds come from how many color sets of three you finish. The table is the same shape as before, keyed off completed sets.

| Completed sets | Diamonds |
| --- | --- |
| 0–2 | 0 |
| 3 | 1 |
| 4 | 2 |
| 5 | 3 |
| 6 | 5 |

Three finished sets is the smallest win. The result line is “You won N diamonds,” or “No win.” Those diamonds sit on the session (`diamondTotal` and `photoDiamondTotal`) and move to the wallet once, when the hand settles. On a pack-linked hand, only the photo-hand diamonds are applied there. The motion rewards were already paid.
