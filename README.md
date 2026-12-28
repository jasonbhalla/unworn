# Unworn

**A complete AR/VR headset in software, running in a browser tab.** Head and hand tracking, room mapping, display and lenses, each built from scratch and open to explore. Switch a part off and see what breaks.

> **Status: early, and moving.** The foundations are in (the math core and its tests); the first
> stage you can open in a browser, the display pipeline with reprojection and lens correction, is
> being built now. This page describes what Unworn is being built to do and says plainly what
> works today.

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

Contributions are welcome now, while the project is young and a contributor can shape it most:
code, tests, measurements from real devices, corrections to the algorithms, ideas and questions.
You do not need a headset. Start with [CONTRIBUTING.md](CONTRIBUTING.md); the shared conventions
(frames, units, naming) are in [docs/conventions.md](docs/conventions.md).

```bash
git clone https://github.com/jasonbhalla/unworn.git
cd unworn
npm install
npm test
```

## License

[MIT](LICENSE)
