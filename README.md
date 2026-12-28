# G1000 NXi Trainer (Cessna 172S)

Run `dist/G1000 NXi Trainer.exe`. Keep the `data` folder beside it: it holds the navigation database, your settings, stored flight plans and scores.

- **Update navigation data:** Settings, Navigation data, Choose file. Use the FAA CIFP zip (new every 28 days on faa.gov).
- **MSFS 2020:** start a flight, then Settings, MSFS 2020, Connect.
- **Yoke and throttle:** Settings, Controls and sound.

For training only. Not an FAA-approved device and not for navigation. Not affiliated with Garmin or Cessna.

## Development

- Run from source: `.venv/Scripts/python.exe g1000/app.py`, or `--serve 8717` to use a browser.
- `tests/auto.js` flies all scenarios (`await T.all()`) and draws every page (`await T.sweep()`).

