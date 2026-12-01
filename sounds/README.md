# Your own sound effects

Put audio files in this folder to replace the game's built-in sounds. The TV plays them.
Name each file after the sound it replaces. These formats work: `.mp3`, `.m4a`, `.aac`, `.wav`, `.ogg`.

| File name (any of the formats above) | When it plays |
|---|---|
| `intro.mp3` | The host starts the game. It plays until the host clicks **Skip intro** or picks the first clue. With no intro file, the game starts with the short built-in round sound and no Skip button. |
| `daily-double.mp3` | A Daily Double is revealed |
| `think.mp3` | Final Jeopardy! responses are open. It stops when the host closes responses. |
| `final.mp3` | Final Jeopardy! category appears |
| `buzz.mp3` | A player rings in |
| `correct.mp3` | The host marks a response correct (also in Final Jeopardy!) |
| `wrong.mp3` | The host marks a response incorrect |
| `time-up.mp3` | Time runs out: a player who rang in didn't answer before their countdown ended, nobody rang in, or Final Jeopardy! responses close. (`times-up.mp3` and `timeup.mp3` also work.) |
| `round.mp3` | A new round starts |
| `end.mp3` | The game ends |
| `clue.mp3` | A clue appears (silent by default) |

Any sound without a file uses the built-in one. After adding or changing files, reload the TV page.
When you click the TV page to start, it briefly lists the sound files it's using, any it couldn't play,
and any whose names it doesn't recognize.

The files must be in the `sounds` folder on the computer that runs the server (`npm start`).

Only use audio you have the right to use. Files in this folder are ignored by git, so they
won't be pushed to GitHub with the rest of the project.
