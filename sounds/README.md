# Your own sound effects

Put audio files in this folder to replace the game's built-in sounds. The TV plays them.
Name each file after the sound it replaces. These formats work: `.mp3`, `.m4a`, `.aac`, `.wav`, `.ogg`.

| File name (any of the formats above) | When it plays |
|---|---|
| `daily-double.mp3` | A Daily Double is revealed |
| `think.mp3` | Final Jeopardy! responses are open. It stops when the host closes responses. |
| `final.mp3` | Final Jeopardy! category appears |
| `buzz.mp3` | A player rings in |
| `correct.mp3` / `wrong.mp3` | The host judges a response |
| `timeup.mp3` | Time runs out |
| `round.mp3` | A new round starts |
| `end.mp3` | The game ends |
| `clue.mp3` | A clue appears (silent by default) |

Any sound without a file uses the built-in one. After adding or changing files, reload the TV page.

Only use audio you have the right to use. Files in this folder are ignored by git, so they
won't be pushed to GitHub with the rest of the project.
