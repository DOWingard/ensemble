# Runs one sound job of the Python engine: the agent's code defines render(), which returns the
# sound as a float array. Called as `python -I -B runner.py <job.json>` inside the job folder; it
# writes the samples (raw little-endian float32, interleaved) and a small JSON report next to the
# job file, and exits 0, or 3 with the code's error in the report.
#
# The runner never imports pedalboard itself (only the agent's code does); its version is read
# from the installed package metadata.
import importlib.metadata
import json
import os
import platform
import random
import sys
import traceback


def versions():
    out = {"python": platform.python_version()}
    for name in ("numpy", "scipy", "pedalboard"):
        try:
            out[name] = importlib.metadata.version(name)
        except importlib.metadata.PackageNotFoundError:
            out[name] = None
    return out


def code_line(exc):
    """The line of the agent's code the error points at, or None."""
    line = None
    for frame in traceback.extract_tb(exc.__traceback__):
        if frame.filename == "sound.py":
            line = frame.lineno
    if line is None and isinstance(exc, SyntaxError) and exc.filename == "sound.py":
        line = exc.lineno
    return line


def main():
    job_path = sys.argv[1]
    folder = os.path.dirname(os.path.abspath(job_path))
    with open(job_path, encoding="utf-8") as f:
        job = json.load(f)
    meta_path = os.path.join(folder, job["meta"])
    out_path = os.path.join(folder, job["out"])

    def report(data):
        with open(meta_path, "w", encoding="utf-8") as f:
            json.dump(data, f)

    import numpy

    seed = int(job["seed"])
    random.seed(seed)
    rng = numpy.random.default_rng(seed)
    channels = int(job["channels"])
    ns = {
        "__name__": "sound",
        "sr": int(job["sampleRate"]),
        "duration": float(job["durationSec"]),
        "channels": channels,
        "seed": seed,
        "rng": rng,
        "np": numpy,
    }
    try:
        exec(compile(job["code"], "sound.py", "exec"), ns)
        render = ns.get("render")
        if not callable(render):
            raise NameError("the code must define render()")
        x = numpy.asarray(render(), dtype=numpy.float32)
        if x.ndim == 1:
            x = x[:, None]
        elif x.ndim == 2 and x.shape[0] <= 2 < x.shape[1]:
            x = x.T
        if x.ndim != 2 or x.shape[1] not in (1, 2) or x.shape[0] == 0:
            raise ValueError(f"render() returned shape {tuple(x.shape)}; expected (frames,) or (frames, channels)")
        x = numpy.ascontiguousarray(x, dtype="<f4")
        x.tofile(out_path)
        report({"frames": int(x.shape[0]), "channels": int(x.shape[1]), "versions": versions()})
        return 0
    except BaseException as exc:  # the agent's code may raise anything, SystemExit included
        if isinstance(exc, KeyboardInterrupt):
            raise
        report({"error": {"type": type(exc).__name__, "message": str(exc)[:1000], "line": code_line(exc)}, "versions": versions()})
        return 3


if __name__ == "__main__":
    sys.exit(main())
