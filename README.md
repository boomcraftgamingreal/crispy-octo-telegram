# G1000 NXi Trainer (Cessna 172S)

- **Windows 10 or 11:** download the zip from [Releases](https://github.com/boomcraftgamingreal/crispy-octo-telegram/releases) and follow the [Windows instructions](WINDOWS.md). Keep the `data` folder beside it: it holds the navigation database, your settings, stored flight plans and scores.
- **Mac with Apple silicon:** download the zip from [Releases](https://github.com/boomcraftgamingreal/crispy-octo-telegram/releases) and follow the [Mac instructions](MAC.md).

## Using it


- **Update navigation data:** Settings, Navigation data, Choose file. Use the FAA CIFP zip (new every 28 days on faa.gov).
- **MSFS 2020 (Windows only):** start a flight, then Settings, MSFS 2020, Connect.
- **Yoke and throttle:** Settings, Controls and sound.

For training only. Not an FAA-approved device and not for navigation. Not affiliated with Garmin or Cessna.

## Development

- Set up: Python 3.12, then `pip install -r requirements.txt`.
- Run from source: `python g1000/app.py`, or `--serve 8717` to use a browser.
- `python tests/run_app.py` runs all the tests in the real app window.
- `sh build_mac.sh` builds the Mac app. GitHub runs the tests and this build on a Mac for every change, and a `mac-v*` tag publishes the download. A `win-v*` tag publishes the Windows app in `dist`.
- `tests/auto.js` flies all scenarios (`await T.all()`) and draws every page (`await T.sweep()`).

