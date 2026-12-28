# Unworn

**A complete AR/VR headset in software, running in a browser tab.** Head and hand tracking, room mapping, display and lenses, each built from scratch and open to explore. Switch a part off and see what breaks.

> **Status: just started.** There is nothing to run yet. This page describes what Unworn is being built to do, and it will say plainly when each part works.

## The idea

A headset is a stack of hard problems that have to work together: knowing where your head is, finding your hands, mapping the room, bending the picture to suit the lenses, and redrawing it in time as you move. On a real device all of it is hidden.

Unworn is being built to put the whole stack in the open:

- **See how a headset works.** Every stage is a real implementation you can read, watch and take apart. Turn off reprojection and the picture smears when the head turns; turn off lens correction and straight lines bend.
- **Test AR/VR apps with no headset.** Point a WebXR app at Unworn in place of a device and it runs as if someone were wearing one.
- **Built for automation.** A command-line tool and a programming interface, so that test scripts and coding agents can move the head and hands, walk through a room, and read back what the app showed.
- **Nothing to install to try it.** It runs in a browser tab.

## Roadmap

The first steps, in order:

1. One stage, done in depth: a page where switching off reprojection smears the picture as the head turns.
2. The same stage driven by a script that moves the head and reads back what was shown.
3. The next stages: lenses, head tracking, hand tracking, room mapping.

## Contributing

It is too early for code contributions, but ideas, questions and pointers to related work are welcome in the issues.

## License

[MIT](LICENSE)
