"""Runs `colab ssh --proxy-mode` for Nova Studio tunnels while refusing to create new VMs."""

import os
import sys

REFUSED = "[nova-studio] refused to create a runtime"
UNSUPPORTED = "[nova-studio] unsupported colab CLI"


def refuse(*_args, **_kwargs):
    sys.stderr.write(REFUSED + ": the session is not recorded, and a tunnel never creates one\n")
    sys.stderr.flush()
    os._exit(3)


def main():
    try:
        from colab_cli.client import Client  # noqa: PLC0415
    except Exception as exc:
        sys.stderr.write("%s: colab_cli.client (%s)\n" % (UNSUPPORTED, type(exc).__name__))
        return 3
    if not callable(getattr(Client, "assign", None)):
        sys.stderr.write(UNSUPPORTED + ": no Client.assign\n")
        return 3
    Client.assign = refuse
    try:
        from colab_cli.cli import main as colab  # noqa: PLC0415
    except Exception as exc:
        sys.stderr.write("%s: colab_cli.cli (%s)\n" % (UNSUPPORTED, type(exc).__name__))
        return 3
    sys.argv[0] = "colab"
    return colab()


if __name__ == "__main__":
    sys.exit(main())
