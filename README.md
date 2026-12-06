# Local Jeopardy!

A Jeopardy! game for your living room. It runs on your home network with:

- **One host** on a laptop. The host console shows the correct responses and runs the game.
- **One TV display**, a browser on the machine plugged into the TV. It shows the board, clues and scores.
- **Three players** with phones as buzzers. Nintendo Joy-Cons work as optional buzzers too.

Games come from [J! Archive](https://j-archive.com). The host console can download them directly, or you can use the command-line downloader.

No installs beyond **Node.js 18 or newer**. The project has zero npm dependencies.

---

## Quick start

1. Install Node.js 18+ from https://nodejs.org (check with `node --version`).
2. In this folder, run:
   ```
   npm start
   ```
   The window prints the addresses and a **host PIN**:
   ```
   Host console : http://localhost:3000/host
   Host PIN     : 4821
   TV display   : http://192.168.1.20:3000/display
   Players join : http://192.168.1.20:3000/play
   ```
3. **Host:** on the laptop, open `http://localhost:3000/host` and enter the PIN.
4. **TV:** on the display machine, open the *TV display* address and click once. That turns on sound and full screen. Press **F** to toggle full screen.
5. **Players:** scan the QR code on the TV, or type the *Players join* address into the phone browser. Then type a **player ID** (for the [leaderboard](#leaderboard); the phone remembers it) and **draw** their name with a finger. A drawn name shows up everywhere: the TV podiums, the ring-in banner, Daily Double and Final Jeopardy! screens, the champion screen, the host console and the phone itself. Players can redraw their name from the lobby. Typed names are only for players without a phone (e.g. with just a Joy-Con), added from the host console with **+ Add player without phone**.
6. Host: **Games → Download from J! Archive**, pick a season and game (or type a game id), click **Load**, then **Start game**.

All devices must be on the same Wi-Fi. The first time you run it, Windows or macOS may ask whether to allow Node.js on the network. Choose **Allow**, at least for private networks.

A small **Practice Game (sample)** is included, so you can test everything before downloading anything.

### Running in Docker

Instead of installing Node.js, you can run it in a container:

1. Copy `.env.example` to `.env` and set `PUBLIC_HOST` to this machine's LAN IP (for example `192.168.1.20`). The container can't see your real network address, so this is what goes into the join link and QR code.
2. Run:
   ```
   docker compose up -d --build
   docker compose logs jeopardy     # shows the addresses and host PIN
   ```
3. Carry on from step 3 above.

`data/`, `games/`, `sounds/` and `fonts/` are mounted from this folder, so your PIN, saved game, downloaded games, sounds and font carry over between the container and `npm start`. Stop with `docker compose down`. To download games from the command line: `docker compose exec jeopardy node download.js …`.

---

## How a clue plays

1. The player in control calls a category and value. The host clicks that cell, and the clue appears on the TV.
2. The host reads the clue aloud, then presses **Space** (*Open buzzers*). The podiums light up and phones turn white.
   - With **Easy Host Mode** on (in **Settings**), the buzzers open by themselves as soon as the clue appears, so the host never presses *Open buzzers*. Players read the clue themselves, so the ring-in time gets extra reading time based on the clue's length (2–15 seconds). It's off by default.
3. The first player to ring in gets a gold podium and a 5-second light countdown. Ringing in **before** the buzzers open locks that player out for ¼ second, like the real show.
4. The host presses **C** (correct) or **X** (incorrect).
   - Correct: they gain the value, take control and the response shows.
   - Incorrect: they lose the value, and the buzzers reopen for everyone else.
5. **R** reveals the response if nobody gets it. **B** returns to the board.

If a player rings in but doesn't answer before their 5-second countdown ends, the time-up sound plays and the host console says so. The host still judges them.

**Daily Doubles** are marked "DD" on the host's board only. The player in control types a wager on their phone, or the host can enter it. No buzzers are used.

**Final Jeopardy!**: by default the game uses **casual rules**, so everyone plays:
- A positive score can wager $0 up to their score, as usual.
- A negative score of −$x can wager up to $x−1, so the best possible finish is −$1.
- At $0 (or −$1) you can't wager, but you still answer the clue.

To use the official rule instead (only positive scores play), turn off *Casual Final Jeopardy!* in **Settings**. The setting takes effect when Final Jeopardy! starts.

The rest of Final Jeopardy! works the same either way: players wager on their phones while the TV shows the category. The host shows the clue (30-second timer), and players **draw** their responses with a finger on their phones. The host sees the drawings live, and nobody else sees one until it's shown. Then the host goes from lowest to highest score: **Show on TV** (the drawing appears big on the TV), then ✓ or ✗, which reveals the wager.

To have players type their responses instead, turn off *Draw Final Jeopardy! responses* in **Settings**. Like casual rules, it takes effect when Final Jeopardy! starts.

Host shortcuts: `Space` open buzzers · `C` correct · `X` incorrect · `R` reveal · `B` back to board · `Ctrl+Z` undo.

**Undo** reverses the last scoring or step. Use it for misclicks or to accept an answer after discussion. Each player's **Edit** button sets their name or score directly.

### Hostless mode

Turn on **Hostless mode** in **Settings** to play without a host:

1. A player taps **Start the game** on their phone, or someone clicks **Start game** on the laptop.
2. The player in control picks a clue on their phone. The buzzers open by themselves, with extra time to read the clue.
3. The first player to ring in answers out loud, then **presses again** (phone or Joy-Con) to see the correct response. Only their phone shows it.
4. They say whether they were right: **✓ / ✗** on their phone, or on a Joy-Con a **quick press = right, hold = wrong**. The buttons only work after a short moment, so an extra tap can't judge by accident. Right takes control and shows the response on the TV. Wrong reopens the buzzers for the others, and the TV shows the response once everyone has tried.
   - To show the response on the TV right away instead (no rebounds), turn off *Hostless: keep the response hidden* in **Settings**.
5. The board comes back by itself. If nobody rings in, the TV shows the response and moves on. When the board is empty, the next round starts by itself. To move on early (say, nobody wants the clues that are left), anyone can tap **Start Double Jeopardy!** at the bottom of their phone during the first round.

Daily Doubles: the player wagers on their phone, answers, presses to reveal, then judges themselves.

Final Jeopardy!: the clue appears once every wager is in. When time's up, the TV shows each response from lowest to highest score. On a player's turn, only their phone shows the correct response, and they mark themselves right or wrong, which reveals their wager. The correct response appears on the TV at the end, followed by the final scores.

The host console still works in hostless mode for fixing mistakes: Undo, editing scores, judging for someone. It doesn't show where the Daily Doubles are.

### Fuck, Marry, Kill break

Turn on **Fuck, Marry, Kill break** in **Settings** for an intermission between Jeopardy! and Double Jeopardy!:

1. Right after the game starts, before the board appears, each phone asks for names, anyone or anything. With 2 players each sends **two** names, with 3 or more each sends **one** (a solo player sends three). Nobody sees what anyone else wrote.
2. The TV shows how many are in. The Jeopardy! round starts once everyone's sent theirs. The host can click **Start the round without waiting** (hostless: **Start without waiting** on a phone).
3. When the Jeopardy! round ends, by which time everyone's forgotten what they wrote, three names are drawn at random and revealed on the TV, with no clue who wrote which. Fight it out.
4. The host clicks **Start Double Jeopardy!** (or **Redraw** for three new picks). In hostless mode, **On to Double Jeopardy!** is on the phones.

The setting takes effect when a game starts. Players who join after the names are asked for sit it out. If nobody sent a name, there's no break.

### Fair buzzing on Wi-Fi

Each device times its own reaction from the moment *it* saw the buzzers open. After the first buzz arrives, the server waits a short window (150 ms by default) and picks the fastest reaction. A phone with laggy Wi-Fi isn't penalized. You can change the window in **Settings**.

---

## Joy-Cons

You have two options. They work together.

- **Pair to the host laptop** (Bluetooth settings; hold the small sync button on the Joy-Con rail). One pair covers two players. In the host console, open **Controllers**, press a button on each Joy-Con to highlight it, and choose who it belongs to.
  - macOS (Safari) and Chrome join a left and right Joy-Con into a single controller. The host console splits that joined pair back into a **Left Joy-Con** buzzer (D-pad, L, ZL, −) and a **Right Joy-Con** buzzer (A, B, X, Y, R, ZR, +), each assignable to its own player. If a joined pair isn't recognised, tick *split into left and right* under that controller. The small SL/SR rail buttons may not register on a joined pair.
  - A single Joy-Con, or any other controller: any button buzzes.
  - A player with no phone? Click **+ Add player without phone** and give them a Joy-Con.
- **Pair to the player's own phone.** Any button press on the controller buzzes from that phone's page. This works in Chrome on Android and Safari on iOS 16+. Keep the page open with the screen on.

Browsers only list a controller after you press one of its buttons. Controller assignments are saved in the host laptop's browser.

---

## Downloading games

From the host console: **Games → Download from J! Archive**. Choose a season to browse, download a random game, or enter a game id. The game id is the number at the end of a J! Archive game link, such as `showgame.php?game_id=`**`8000`**.

From the command line:
```
node download.js 8000 8001              # specific games
node download.js --seasons              # list seasons
node download.js --season 40            # list games in season 40
node download.js --season 40 --random 3 # 3 random games from season 40
node download.js --season 40 --latest 5 # 5 most recent games in season 40
```
Games are saved as JSON in `games/`. Downloads go one at a time with a pause between them, to be polite to J! Archive, a fan-run site.

Notes:
- Clues never revealed on the show are blank on the board.
- Some clues used pictures or video. The TV shows linked pictures when it can, and the host console links to the media.
- If a page can't be parsed, the raw HTML is saved to `games/_debug/` so the parser can be fixed.

---

## Board font

The game uses built-in fonts. To get the classic board look, download **Geoparody** (formerly called Gyparody; Regular and Heavy are free from Typodermic Fonts) and put the font files in the `fonts/` folder, then reload the pages. [`fonts/README.md`](fonts/README.md) lists the file names it looks for. The `fonts/` folder is ignored by git.

## Keeping the TV awake

When you click the TV page to start, it asks the browser to keep the screen on. If the TV page is opened at `http://localhost:3000/display` (on the server computer), the browser's wake lock is used. Over the network it plays a tiny invisible video loop, which most browsers treat as "watching a video". It renews that request every time the TV screen changes (a new clue, back from a break) and every few minutes while idle, in case it was quietly dropped.

A web page can't wake a screen that has already dimmed. Only real input or the OS can do that. So if the screen still dims:

- **Firefox on another machine (e.g. a Steam Machine):** turn on the proper wake lock. Open `about:config`, search for `dom.securecontext.allowlist`, and set it to the server's IP (e.g. `192.168.1.20`; separate several with commas). Reload the TV page. Firefox then treats the page as secure and uses the real wake lock instead of the video trick.
- **SteamOS Game Mode:** Steam controls dimming. Set *Settings → Display → Dim screen after* and *Settings → Power → Sleep after* to *Never* (or longer than a break).
- **SteamOS Desktop Mode / other Linux desktops:** *System Settings → Power Management*: turn off *Dim screen* and *Turn off screen*, or raise the times.

## Sound effects

The TV plays the sounds, after you click the TV page once. Built-in sounds are generated by the game. During Final Jeopardy! the TV plays original "thinking" music (a ticking clock over a simple chord loop) until responses close.

To use your own sounds, put audio files in the `sounds/` folder with names like `intro.mp3`, `daily-double.mp3`, `think.mp3`, `correct.mp3` and `time-up.mp3`, then reload the TV page. With an `intro` file, the intro plays when the game starts and the host console shows **Skip intro**. [`sounds/README.md`](sounds/README.md) lists every name. The think music stops as soon as the host closes responses. Files in `sounds/` are ignored by git, so they won't be pushed with the project.

## Leaderboard

Every player has a **player ID** (letters, numbers, `-` and `_`), typed when they join. Their record follows the ID, so they can redraw their name any time and still keep their stats. Use the same ID every game. For players added from the host console, the host enters it (and can change anyone's ID with **Edit**).

When a game ends:

- Like the show, the highest score wins, but only above $0. Tied winners are co-champions. Only winners add their final score to their **total winnings**; everyone else just gets a game played.
- The champion screen on the TV shows the champion's **total wins** (not just consecutive ones) and **total winnings**.
- In the next game, last game's champion picks the first clue (if they're playing). Otherwise someone at random does.

**Leaderboard** in the host console lists everyone who has played: games played, games won and total winnings. Results are kept in `data/leaderboard.json`. Undoing the end of a game takes its result back off. Finishing it again counts it once.

## Played games and the next game

A game is marked **Played** in **Games** when it reaches the final scores; you can also mark or unmark games yourself. The list shows when each was played. **Download the next game** at the top of the list fetches the J! Archive game that aired after the last one you played. The record is kept in `data/played.json`.

## Settings and options

- **Settings** in the host console: seconds to ring in, answer countdown, early-buzz lockout, buzz fairness window, Final Jeopardy! time, auto-reopening buzzers after a wrong answer, casual Final Jeopardy! rules (on by default), drawn Final Jeopardy! responses (on by default), Easy Host Mode (off by default), Hostless mode (off by default), Fuck, Marry, Kill break (off by default), Max players, and **Easier-to-read clues** (off by default).
- **Easier-to-read clues** is an accessibility setting: clues and responses appear on the TV and phones as written, in normal capitalization instead of ALL CAPS. Games from J! Archive keep their original capitalization, so names stay capitalized.
- A player's **Edit** button in the host console can also switch a drawn name back to the typed one.
- **Max players** in Settings changes the number of podiums (1–8). To lower it, remove the players in the extra seats first.
- Environment variables:
  - `PORT=8080 npm start` uses a different port.
  - `HOST_PIN=1234 npm start` sets a fixed PIN. Otherwise a random PIN is saved in `data/host-pin.txt`.
  - `MAX_PLAYERS=4 npm start` sets the number of podiums for a fresh start. Once a game has been saved, the **Max players** setting is used instead.
- The game state is saved to `data/state.json`. If the server restarts mid-game, it picks up where it left off, and phones reconnect automatically.

---

## Troubleshooting

- **Phones can't connect.** Make sure they're on the same Wi-Fi, not cellular or a guest network. Allow Node.js through the laptop firewall. If the printed address is wrong, the window lists *Other addresses* to try.
- **No QR code on the TV.** The QR library loads from the internet. Without internet, just type the address shown.
- **No sound on the TV.** Click the TV page once. Browsers block sound until you interact with the page.
- **Forgot the PIN.** It's in the server window and in `data/host-pin.txt`.

## Project layout

```
server.js          HTTP server, live updates (server-sent events), API
lib/game.js        game rules and state machine
lib/jarchive.js    J! Archive downloader and parser
lib/leaderboard.js wins and winnings per player ID (data/leaderboard.json)
download.js        command-line downloader
public/            host.html, display.html, play.html, shared common.js / base.css
games/             downloaded games (sample-practice-game.json included)
test/run.js        tests: npm test
```

Jeopardy! is a trademark of Jeopardy Productions, Inc. This is an unofficial fan project for private home use and is not affiliated with or endorsed by Jeopardy Productions or J! Archive.
