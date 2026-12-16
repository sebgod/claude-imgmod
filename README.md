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
- Each session has a viewer of its own. A split opens only in the session's own tab: while another tab is in front the
  images wait, the tab gets a bell, and they open when you are back.

In the viewer: `n` and `p`, Page Down and Page Up, or Alt and the wheel go to the next and previous image. `f` fits, `1` is one
to one, `+`, `-` or the wheel zoom, arrows or a drag move, `q` closes.

## Limits

- Two tabs with the same title are taken for each other, since the title is all Windows Terminal tells about the tab in front.
- The file behind `[Image #1]` is looked up in Claude Code's temporary folder, a place it does not document. Should that change,
  `/img` asks for the path instead.

## Working on it

`claude --plugin-dir <this folder>` runs it from here, `claude plugin validate .` and `claude plugin test .` check it. A
`viewer/imgcat.exe` in this folder is used before the installed one.
