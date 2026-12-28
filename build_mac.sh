#!/bin/sh
# Builds "dist/G1000 NXi Trainer.app" and a zip of it for the kind of Mac it runs on.
set -e
cd "$(dirname "$0")"
NAME="G1000 NXi Trainer"
python3 -m PyInstaller --noconfirm --windowed --name "$NAME" --osx-bundle-identifier io.github.boomcraftgamingreal.g1000trainer \
  --distpath dist --workpath build --specpath build --paths "$PWD/g1000" --hidden-import Security \
  --add-data "$PWD/g1000/web:web" --add-data "$PWD/data/navdata.db:seed" g1000/app.py
codesign --verify --deep --strict "dist/$NAME.app"
ditto -c -k --keepParent "dist/$NAME.app" "dist/G1000-NXi-Trainer-Mac-Apple-silicon.zip"
