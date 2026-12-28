# @alga-psa/emulator-host

The host for in-process service emulators. It serves each emulated vendor API on
its own port, adds transport faults and a virtual clock, and exposes one control
API and console for all of them.

You use it with an emulator package. The
[Stripe emulator guide](https://github.com/Nine-Minds/alga-psa/tree/main/packages/emulators/stripe#readme)
shows how to start one in your tests:

```bash
npm install --save-dev @alga-psa/emulator-host @alga-psa/emulator-stripe
```

To run it as a separate process instead, use the `algasim` command:

```bash
npx algasim serve --module @alga-psa/emulator-stripe --seed 42
```

The control API then listens on port 9500 and Stripe on port 4050.
`npx algasim --help` lists the client commands.

The supported surface is `EmulatorHost`, the control API and each emulator's
seeders and actions. Other exports may change in any 0.x release.

The ports have no access control and listen on all network interfaces. Run the
host only on trusted networks.

## License

[AGPL-3.0-only](https://www.gnu.org/licenses/agpl-3.0.html). The full text is in
the `LICENSE` file in this package.
