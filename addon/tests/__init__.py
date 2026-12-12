# The add-on's Python checks, run with Anki's own packages: npm run test:addon.
#
# Anki's installer splits the `anki` package between app/ (its launcher) and app_packages/ (the
# rest), and only the launcher half is found by name, so the other half is added here.

import os
import sys

import anki

for _path in sys.path:
    _half = os.path.join(_path, "anki")
    if os.path.basename(_path.rstrip("\\/")) == "app_packages" and os.path.isdir(_half) and _half not in anki.__path__:
        anki.__path__.append(_half)
