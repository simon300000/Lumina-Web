# SPDX-License-Identifier: AGPL-3.0-only
"""Flat geometry batches shared by gen_geos*.py (layout: native/wasm/geos/binding.cpp).

`grids` replaces `scales`: it is shapely.get_precision(). geos.ts turns the grid of an
input into a scale with 1 / grid, as GEOSGeom_setPrecision does. This assumes that
every grid in the fixtures survives that round trip; nothing here checks it.
"""
from __future__ import annotations

import numpy as np
import shapely


class Pool:
    """Collects geometries (or None) and stores them as one batch."""

    def __init__(self) -> None:
        self.ints: list[int] = []
        self.grids: list[float] = []
        self.coords: list[np.ndarray] = []
        self.count = 0

    def add(self, geometry) -> int:
        self._write(geometry)
        self.count += 1
        return self.count - 1

    def _line(self, geometry) -> None:
        xy = shapely.get_coordinates(geometry)
        self.ints.append(len(xy))
        self.coords.append(xy)

    def _write(self, geometry) -> None:
        if geometry is None:
            self.ints.append(-1)
            return
        kind = int(shapely.get_type_id(geometry))
        self.ints += [kind, int(shapely.get_srid(geometry))]
        self.grids.append(float(shapely.get_precision(geometry)))
        if kind <= 2:
            self._line(geometry)
        elif kind == 3:
            if geometry.is_empty:
                self.ints.append(0)
                return
            rings = [geometry.exterior, *geometry.interiors]
            self.ints.append(len(rings))
            for ring in rings:
                self._line(ring)
        else:
            parts = [shapely.get_geometry(geometry, i) for i in range(shapely.get_num_geometries(geometry))]
            self.ints.append(len(parts))
            for part in parts:
                self._write(part)

    def arrays(self, prefix: str) -> dict[str, np.ndarray]:
        coords = np.concatenate(self.coords) if self.coords else np.empty((0, 2))
        return {
            f"{prefix}_count": np.array([self.count], dtype=np.int32),
            f"{prefix}_ints": np.array(self.ints, dtype=np.int32),
            f"{prefix}_grids": np.array(self.grids, dtype=np.float64),
            f"{prefix}_coords": coords.reshape(-1).astype(np.float64),
        }
