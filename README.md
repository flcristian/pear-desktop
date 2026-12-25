# YouTube Music Reloaded

A desktop YouTube Music app built on [pear-desktop](https://github.com/pear-devs/pear-desktop), with plugins of our own that turn it into a DJ setup: seamless, beat-matched transitions, an Auto DJ, a full EQ, several speakers at once, and listening together with friends.

Everything below is ours. Seamless Crossfade and Auto DJ are on by default.

## Shortcuts

| Shortcut | What it opens |
|---|---|
| `Cmd+Shift+S` | Sound panel (EQ, A/B sides, a tab per speaker) |
| `Cmd+Shift+D` | Auto DJ view |
| `Cmd+Shift+B` | Extra speakers |
| `Cmd+Shift+T` | Transition view |
| `Cmd+Shift+V` | Waveform on / off |
| `Cmd+Shift+.` | Settings for our plugins |

On Windows and Linux, `Ctrl` instead of `Cmd`.

## Seamless Crossfade

Every song change is a crossfade: the song you leave keeps playing and fades out while the next one fades in, including when you press Next or click another song. It reuses the audio the player already downloaded (a live copy of the player's stream), so there are no extra streams.

- **Beat-matched**: the two songs are lined up on beats, bars and phrases. Transition lengths are set in beats, and the next song's drop can land as the transition ends.
- **Transition styles**: Crossfade, Tape stop, Filter, Bass swap, Echo out, Loop out (repeats the last bar, sample-accurately), Filter + tape stop, Tape stop + filter in, Fireworks.
- **Fade curves**: equal power, linear, steep, and "linear in, exponential out".
- **Loudness matching**: every song plays at the same loudness, quiet ones included, through a safety limiter so boosts never clip.
- **Play from…**: in a song's menu, on home page cards and on the search top result. Pick a point (or a part) on the song's waveform and play it from there, with its own transition if you like.
- **Best parts**: each song's best part comes from YouTube's "Most replayed" graph, with its edges moved onto phrase or bar starts. "Play best parts" and "Shuffle best parts" in a playlist's or album's menu play only the best parts, for all songs or as many as you set.
- **DJ shuffle**: while a shuffled run plays, the song that mixes best with the current one (tempo, key, energy) is moved up next. Plain "Shuffle play" is still in playlist menus.
- **Transition view** (`Cmd+Shift+T`): the playing song and the next one around where they meet, with beat, bar and phrase marks, tempo and key, and how far a transition has got.
- **Song rows**: on hover, "play next" and "add to queue" buttons in place of the select box. Queue drag and drop fixes.

### Auto DJ

Mixes your queue like a DJ until you turn it off:

- Each song plays around its best part, starting and ending on phrase starts.
- Next comes the queued song that fits best by tempo, key (Camelot) and energy, and the transition is picked to suit the pair. For example, a long bass swap when tempos and keys match, or a filter blend when the keys clash.
- **Auto EQ**: balances the low and high end per song, towards a typical club mix.
- **DJ moves** going into a new phrase, shaped by the music: low-pass dip and sweep, high-pass build, bass cut, echo throw, reverb wash, trance gate, flanger, noise riser, and combos (big build, breakdown, gate build, echo freeze). Bass boosts under risers. You choose which moves it may use, how often, and they're remembered.
- **Auto DJ view** (`Cmd+Shift+D`): a floating window that can shrink to a mini bar or pop out into a window of its own. It shows the song's part and where it mixes out, the phrase beat by beat with the move coming up, the next song and the transition into it, the spectrum with Auto DJ's EQ over it, and a log. It also has:
  - a list of upcoming songs that match, to mix into next;
  - a pick for the transition into the next song;
  - "Mix now", "Clear queue", play from a playlist, and "Only my queue" (no autoplay songs).
- **Player page dashboard**: while Auto DJ is on, its view follows under the song's image.

## Sound

The sound panel (`Cmd+Shift+S`): an equalizer for everything that plays, crossfades included.

- **Two sounds side by side, A and B.** Each has DJ mixer knobs (gain, low, mid, high, filter), presets and a 10-band graphic EQ. Click a side to switch to it, crossfading. There are fade in, fade out and switch fades, and `Shift+Backspace` fades everything off or on.
- **Played with both hands**: side A with `A`/`D` and `W`/`S`, side B with the arrow keys. Tap for a step, hold to turn. `Backspace` resets the last change. Every value can also be typed.
- **A tab per speaker**: with extra speakers playing, each one (and the Mac's own output) gets a tab with its own gain, low, mid, high, filter, presets and EQ, on top of the main sound. Only that speaker hears it, for example a high-pass on a small speaker or a low-pass on a subwoofer.

## Waveform Seekbar

The whole song as a SoundCloud-style waveform in place of the progress bar (`Cmd+Shift+V`):

- The part that plays is in red, and you click or drag to seek.
- Drag the white line at the part's end to change where the song ends.
- Sung parts are coloured, from YouTube Music's timed lyrics matched to who sings on Genius, or guessed from the audio.
- Each song is analysed for tempo, beats, bars, phrases, key, drop, loudness and vocals. Crossfades, Auto DJ and the song library use these.
- YouTube now streams songs in pieces, so a song can't be downloaded whole. A hidden, muted window lets the player load it, and the pieces are put back together in time order. The playing song loads first and the next one right after. Skipping stops the old song's load, and the waveform is drawn as it loads.

## Song Library

- Keeps each analysed song's details (tempo, key, drop, energy, sung parts) on this computer, never its audio.
- "Analyze song" and "Analyze playlist" in menus. The playing song is analysed by itself.
- A badge on rows, cards and queue items shows each song's tempo and key. Songs that would mix well after the playing one are green: filled when tempo and key fit, outlined when only the tempo does.

## Extra speakers

Plays what the app plays on several speakers at once, like JBL's party mode (`Cmd+Shift+B`): Bluetooth, AirPlay, built-in, anything macOS sees.

- Each speaker has its own volume.
- **Synced automatically**: it measures how late each speaker plays and lines them up. It measures again every 15 seconds, since each speaker runs on its own clock and drifts.
- **Mic calibration**: put the Mac between the speakers. Each speaker plays short bursts in its own pitch band, and the microphone hears how late each one really is.
- **Two columns, "Not synced" and "Synced together"**: speakers that already sound together move together, so moving one by −5 ms moves them all.
- The Mac's own output can be delayed too, so the slower speakers catch up.

## Listen Together

Friends on your Wi-Fi hear what you play, Auto DJ's mixes and effects included, in sync, from their browser:

- Open the link from the plugin's menu. Their page is laid out like the app: Home, Explore, Library, search, any album, artist or playlist, as your account sees it.
- They can play and queue songs, and control the player and Auto DJ. They can't like or dislike songs or change your playlists.
- The sound comes over WebRTC (stereo Opus, high bitrate). Friends outside your network can listen through a tunnel (for example ngrok) to a plain audio stream, a few seconds behind.
- The app tells you what friends do: who comes and goes, and what they change.

## MCP Bridge

Lets Claude control the app through MCP. The plugin opens a local, token-protected endpoint (127.0.0.1 only), and `mcp/server.mjs` is the MCP server that talks to it.

Tools: `now_playing`, `play`, `play_next`, `add_to_queue`, `get_queue`, `next`, `previous`, `pause`, `resume`, `seek`, `set_volume`, `search_songs`, `search_artists`, `get_artist_songs`, `list_playlists`, `get_playlist_songs`, `song_details`, `get_best_part`, `get_waveform`, `get_crossfade`, `set_crossfade`.

## Under the hood

Changes outside the plugins themselves:

- **Master bus**: everything the app plays goes through one chain, so the EQ, Auto DJ's moves, extra speakers and Listen Together all get the same sound.
- **Plugins start reliably**: one failing doesn't stop the others, none starts twice, and plugins that are on by default stay on when their settings are first saved.
- **Saved lists replace defaults** instead of being merged into them, so an unticked option doesn't come back.
- **Developing**: a changed plugin is swapped in place without reloading the app, so the music keeps playing. Unchanged main and preload code isn't rebuilt.
- **A settings modal for our plugins** (`Cmd+Shift+.`) that scrolls and fits the window.
