# claude-imgmod

A Claude Code mod, `imgcat`, that shows the images of a session in a Windows Terminal split beside it, as real pixels (sixel)
and not as blocks. The viewer is [SharpAstro.Imgcat](https://github.com/SharpAstro/Console.Lib/tree/main/src/ImgCat).

## Install

Needs Windows Terminal 1.22 or later, and the viewer, a .NET 10 tool:

```
dotnet tool install --global SharpAstro.Imgcat
```

Then at the prompt of a Claude Code session in the terminal:

```
/plugin install imgcat --marketplace sebgod/claude-imgmod
```

## What it does

- Images Claude sends with SendUserFile open the viewer by themselves. Images Claude only reads join a viewer that is open,
  behind the one being looked at.
- `/img <path> [path ...]` shows images; `/img` alone opens the last ones again. An image or a path pasted into the prompt,
  which turns into `[Image #1]`, works as well.
- Ask in plain words ("show me both sheets") and Claude calls `show_image`. It costs no image tokens: Claude does not see them.
- Each session has a viewer of its own. A split opens only beside the session, and only while you are there: while another
  tab or another program has the keyboard the images wait, the tab gets a bell, and they open when you are back. A viewer that
  is open shows them at once.
- Each session keeps a log of what it was asked, the focus it read and what the viewer answered, in
  `%LOCALAPPDATA%\imgcat\claude-<session id>.log`: the place to look when a split opened in the wrong tab or did not open.

In the viewer: `n` and `p`, Page Down and Page Up, or Alt and the wheel go to the next and previous image. `f` fits, `1` is one
to one, `+`, `-` or the wheel zoom, arrows or a drag move, `q` closes.

## Limits

- Windows Terminal splits the pane that has the keyboard, and no command names another. So the focus as Claude Code reports it
  decides, and where it does not know, the title of the tab in front. A tab with another name than its session then makes the
  images wait, and a tab with the same name gets the split.
- Images that waited open once the keyboard has stayed in the session's pane for a second, not as you go past its tab: wt
  would split the pane you went on to. imgcat asks once more right before it splits, since it is seconds in starting on a busy
  machine. And a split takes the keyboard from the pane for a moment and gives it back; where the keyboard left and did not come
  back, the split opened in the tab you went to, so it is closed again and the images wait. This needs imgcat 7.4 or later (`dotnet
  tool update --global SharpAstro.Imgcat`).
- The file behind `[Image #1]` is looked up in Claude Code's temporary folder, a place it does not document. Should that change,
  `/img` asks for the path instead.

## Working on it

`claude --plugin-dir <this folder>` runs it from here, `claude plugin validate .` and `claude plugin test .` check it. A
`viewer/imgcat.exe` in this folder is used before the installed one.
