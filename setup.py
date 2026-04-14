#!/usr/bin/env python3
"""
Minimal setup.py shim for pyproject-based builds.
"""

from setuptools import find_packages, setup


if __name__ == "__main__":
    setup(
        packages=find_packages(where="src"),
        package_dir={"": "src"},
        test_suite="tests",
    )
