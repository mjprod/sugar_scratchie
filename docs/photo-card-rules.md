# Photo card rules

A photo card is a still scratch. You scratch the clothes off a photo, find every symbol, then tap each colored set in order. Diamonds come from how many color sets you finish.

## Getting a card

A photo card belongs to a **model** (creator) and has its own theme. Operator workshop still builds up to **10 slots** under a motion card on disk (`{motionId}_slot_01` … `_slot_10`); once published, the player catalog treats each as its own card beside motion cards. Collection lists photo cards next to motion cards for that model and theme. An unowned card stays locked.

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

- **3 copies** share one bubble color. The first triple on the body is Blue, then Green, Pink, Orange. At most four triples are rolled so each color is unique — “tap the same color” always means one set.
- **1 or 2 copies** stay bare. They do not get a bubble.

## How a turn plays

The theme intro plays once per theme. After it, Ready → Go unlocks the body. A top **5 → 4 → 3 → 2 → 1** counter runs. Scratch fast: if the garment hits **100% clear before those 5 seconds end**, the card is **on fire** (diamond prize **×10**). If 100% comes after 5 seconds, the card stays normal. The FIRE badge appears when you clear in time. The coach says “Match the symbols on her,” then “N of 16 found — keep scratching.”

Scratching is in UV space. A body symbol appears only when the scratch map at that point is about **55%** clear, so a nearby stroke does not pop an icon that is still under clothes. The symbol stays bare while you scratch. When the scratch is finished — every symbol found and the clothes cleared — a color bubble lands on each triple. Symbols that appear once or twice stay as the icon. The theme’s bubble set is the one resolved for that card’s theme.

Points are the taps, not the scratch. Nothing marks which bubble comes next. After the bubbles are on the symbols, a **15-second** collect timer runs (PhotoCountdown, digits rolling 999→100). A tap that counts pops that current number above the bubble (same falling 999→100 digits as the timer), times the combo streak already earned (×1 until a set is finished, then ×2, ×3, and ×4 from the fourth set on). Pops never climb above the previous one as the timer falls. The pop is display only — it does not change diamonds. Keep tapping the **same color** until that set of three is done — a combo only counts when you finish same-color sets in a row. Press a different color and Pop error plays **once** on that bubble; that whole color set is gone, any in-progress color restarts from zero taps, and the combo streak restarts. If the timer hits zero, every unfinished set is lost and the card resolves. The round also ends once every set is finished or lost earlier, and only finished sets count toward the prize. A tap that counts plays the After click lottie when that file is in the set.

Tap sounds (Symbols page, “Tap sounds”): each tap that counts plays the next note of a 12-note scale and the last note holds. The counter restarts with the photo round. On notes 4, 6, and 8 the tap plays a random pop-moan take instead of the plain note. Finishing a set of three can add a combo moan on top of that last tap: the 2nd finished set in a row plays Combo, the 3rd Nice Combo, and the 4th and later Ultra Combo. The first set after the round starts (or after a miss) has no combo. A wrong tap plays Ouch 1 or Ouch 2 at random (never the same one twice in a row), does not advance the scale, and restarts the combo streak. Diamond scoring still counts every finished set, not the streak. The Game sounds switch mutes all of it.

The clothes can clear while color sets are still open. The card stays, and the coach says “Tap the same color.” It advances only when the garment is clear, every symbol is found, and every color set is finished. A card with no triples resolves as soon as the garment and the hunt are done.

Auto-scratch stays locked until the hunt is done; its label is “Find all N matches first — auto scratch finishes the reveal.”

The next card in the hand loads. When the hand is empty, the photo phase ends and play returns to `/game`.

A card with no symbol points uses the old rule: if any rolled symbol appears **3** times, that card is a win.

## Scoring

Diamonds come from how many color sets of three you finish. The table is the same shape as before, keyed off completed sets. Fire mode multiplies that prize by **10** when the card paid more than zero.

| Completed sets | Diamonds | Fire mode |
| --- | --- | --- |
| 0–2 | 0 | 0 |
| 3 | 1 | 10 |
| 4 | 2 | 20 |
| 5 | 3 | 30 |
| 6 | 5 | 50 |

Three finished sets is the smallest win. The result line is “You won N diamonds,” or “No win.” Those diamonds sit on the session (`diamondTotal` and `photoDiamondTotal`) and move to the wallet once, when the hand settles. On a pack-linked hand, only the photo-hand diamonds are applied there. The motion rewards were already paid.
