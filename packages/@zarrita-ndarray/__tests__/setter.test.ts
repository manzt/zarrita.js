import ndarray, { type TypedArray } from "ndarray";
import { assign } from "ndarray-ops";
import { describe, expect, it } from "vite-plus/test";
import {
  _zarrita_internal_getStrides as get_strides,
  type Projection,
  slice,
  _zarrita_internal_sliceIndices as slice_indices,
} from "zarrita";

import { _internal_setter } from "../src/index.js";

function to_c<T extends TypedArray>({ data, shape, stride }: ndarray.NdArray<T>) {
  let size = shape.reduce((a, b) => a * b, 1);
  // @ts-expect-error - constructor exists on TypedArray.*
  let out = ndarray(new data.constructor(size), shape);
  assign(out, ndarray(data, shape, stride));
  return out;
}

describe("setter", () => {
  it("setter.setScalar - fill", async () => {
    let a = _internal_setter.prepare(
      new Float32Array(2 * 3 * 4),
      [2, 3, 4],
      get_strides([2, 3, 4], "C"),
    );

    let sel = [2, 3, 4].map((size) => slice_indices(slice(null), size));
    _internal_setter.setScalar(a, sel, 1);
    // oxfmt-ignore
    expect(a.data).toStrictEqual(new Float32Array([
      1, 1, 1, 1,
      1, 1, 1, 1,
      1, 1, 1, 1,

      1, 1, 1, 1,
      1, 1, 1, 1,
      1, 1, 1, 1,
    ]));
  });

  it("setter.setScalar - point", async () => {
    let a = _internal_setter.prepare(
      new Float32Array(2 * 3 * 4),
      [2, 3, 4],
      get_strides([2, 3, 4], "C"),
    );

    _internal_setter.setScalar(a, [0, 0, 0], 1);
    // oxfmt-ignore
    expect(a.data).toStrictEqual(new Float32Array([
      1, 0, 0, 0,
      0, 0, 0, 0,
      0, 0, 0, 0,

      0, 0, 0, 0,
      0, 0, 0, 0,
      0, 0, 0, 0,
    ]));

    _internal_setter.setScalar(a, [1, 1, 1], 2);
    // oxfmt-ignore
    expect(a.data).toStrictEqual(new Float32Array([
      1, 0, 0, 0,
      0, 0, 0, 0,
      0, 0, 0, 0,

      0, 0, 0, 0,
      0, 2, 0, 0,
      0, 0, 0, 0,
    ]));

    _internal_setter.setScalar(a, [1, 2, 3], 3);
    // oxfmt-ignore
    expect(a.data).toStrictEqual(new Float32Array([
      1, 0, 0, 0,
      0, 0, 0, 0,
      0, 0, 0, 0,

      0, 0, 0, 0,
      0, 2, 0, 0,
      0, 0, 0, 3,
    ]));

    _internal_setter.setScalar(a, [1, 2, 2], 4);
    // oxfmt-ignore
    expect(a.data).toStrictEqual(new Float32Array([
      1, 0, 0, 0,
      0, 0, 0, 0,
      0, 0, 0, 0,

      0, 0, 0, 0,
      0, 2, 0, 0,
      0, 0, 4, 3,
    ]));
  });

  it("setter.setScalar - mixed", async () => {
    let a = _internal_setter.prepare(
      new Float32Array(2 * 3 * 4),
      [2, 3, 4],
      get_strides([2, 3, 4], "C"),
    );

    let sel = [slice_indices(slice(null), 2), slice_indices(slice(2), 3), 0];
    _internal_setter.setScalar(a, sel, 1);
    // oxfmt-ignore
    expect(a.data).toStrictEqual(new Float32Array([
      1, 0, 0, 0,
      1, 0, 0, 0,
      0, 0, 0, 0,

      1, 0, 0, 0,
      1, 0, 0, 0,
      0, 0, 0, 0,
    ]));

    sel = [0, slice_indices(slice(null), 3), slice_indices(slice(null), 4)];
    _internal_setter.setScalar(a, sel, 2);

    // oxfmt-ignore
    expect(a.data).toStrictEqual(new Float32Array([
      2, 2, 2, 2,
      2, 2, 2, 2,
      2, 2, 2, 2,

      1, 0, 0, 0,
      1, 0, 0, 0,
      0, 0, 0, 0,
    ]));
  });

  it("setter.setScalar - mixed F order", async () => {
    let f = _internal_setter.prepare<"float32">(
      new Float32Array(2 * 3 * 4),
      [2, 3, 4],
      get_strides([2, 3, 4], "F"),
    );

    let sel = [slice_indices(slice(null), 2), slice_indices(slice(2), 3), 0];
    _internal_setter.setScalar(f, sel, 1);
    // oxfmt-ignore
    expect(f.data).toStrictEqual(new Float32Array([
      1, 1, 1, 1, 0, 0,
      0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0,
    ]));

    sel = [0, slice_indices(slice(null), 3), slice_indices(slice(null), 4)];
    _internal_setter.setScalar(f, sel, 2);

    // oxfmt-ignore
    expect(f.data).toStrictEqual(new Float32Array([
      2, 1, 2, 1, 2, 0,
      2, 0, 2, 0, 2, 0,
      2, 0, 2, 0, 2, 0,
      2, 0, 2, 0, 2, 0,
    ]));

    // oxfmt-ignore
    expect(to_c(f).data).toStrictEqual(new Float32Array([
      2, 2, 2, 2,
      2, 2, 2, 2,
      2, 2, 2, 2,

      1, 0, 0, 0,
      1, 0, 0, 0,
      0, 0, 0, 0,
    ]));
  });

  it("setFromChunk - complete", async () => {
    let dest = _internal_setter.prepare(
      new Float32Array(2 * 3 * 4),
      [2, 3, 4],
      get_strides([2, 3, 4], "C"),
    );

    let src = _internal_setter.prepare(
      new Float32Array(2 * 2 * 2).fill(1),
      [2, 2, 2],
      get_strides([2, 2, 2], "C"),
    );

    let mapping: Projection[] = [
      { from: [0, 2, 1], to: [0, 2, 1] },
      { from: [0, 2, 1], to: [0, 2, 1] },
      { from: [0, 2, 1], to: [0, 2, 1] },
    ];

    _internal_setter.setFromChunk(dest, src, mapping);
    // oxfmt-ignore
    expect(dest.data).toStrictEqual(new Float32Array([
      1, 1, 0, 0,
      1, 1, 0, 0,
      0, 0, 0, 0,

      1, 1, 0, 0,
      1, 1, 0, 0,
      0, 0, 0, 0,
    ]));
  });

  it("setFromChunk - from complete to strided", async () => {
    let dest = _internal_setter.prepare(
      new Float32Array(2 * 3 * 4),
      [2, 3, 4],
      get_strides([2, 3, 4], "C"),
    );

    let src = _internal_setter.prepare(
      new Float32Array(2 * 2 * 2).fill(2),
      [2, 2, 2],
      get_strides([2, 2, 2], "C"),
    );

    let mapping: Projection[] = [
      { from: [0, 2, 1], to: [0, 2, 1] },
      { from: [0, 2, 1], to: [0, 3, 2] },
      { from: [0, 2, 1], to: [0, 4, 2] },
    ];

    _internal_setter.setFromChunk(dest, src, mapping);
    // oxfmt-ignore
    expect(dest.data).toStrictEqual(new Float32Array([
      2, 0, 2, 0,
      0, 0, 0, 0,
      2, 0, 2, 0,

      2, 0, 2, 0,
      0, 0, 0, 0,
      2, 0, 2, 0,
    ]));
  });

  it("setFromChunk - from strided to complete", async () => {
    let dest = _internal_setter.prepare(
      new Float32Array(2 * 2 * 2),
      [2, 2, 2],
      get_strides([2, 2, 2], "C"),
    );

    let src = _internal_setter.prepare(
      // oxfmt-ignore
      new Float32Array([
        2, 0, 2, 0,
        0, 0, 0, 0,
        2, 0, 2, 0,

        2, 0, 2, 0,
        0, 0, 0, 0,
        2, 0, 2, 0,
      ]),
      [2, 3, 4],
      get_strides([2, 3, 4], "C"),
    );

    let mapping: Projection[] = [
      { to: [0, 2, 1], from: [0, 2, 1] },
      { to: [0, 2, 1], from: [0, 3, 2] },
      { to: [0, 2, 1], from: [0, 4, 2] },
    ];

    _internal_setter.setFromChunk(dest, src, mapping);
    expect(dest.data).toStrictEqual(new Float32Array(2 * 2 * 2).fill(2));
  });

  it("setFromChunk - src squeezed", async () => {
    let dest = _internal_setter.prepare(
      new Float32Array(2 * 3 * 4),
      [2, 3, 4],
      get_strides([2, 3, 4], "C"),
    );

    let src = _internal_setter.prepare(
      new Float32Array([2, 0, 0, 2]),
      [4],
      get_strides([4], "C"),
    );

    let mapping: Projection[] = [
      { to: 0, from: null },
      { to: [0, 3, 2], from: [0, 4, 3] },
      { to: 1, from: null },
    ];

    _internal_setter.setFromChunk(dest, src, mapping);
    // oxfmt-ignore
    expect(dest.data).toStrictEqual(new Float32Array([
      0, 2, 0, 0,
      0, 0, 0, 0,
      0, 2, 0, 0,

      0, 0, 0, 0,
      0, 0, 0, 0,
      0, 0, 0, 0,
    ]));
  });

  it("setFromChunk - dest squeezed", async () => {
    let dest = _internal_setter.prepare(
      new Float32Array(4),
      [4],
      get_strides([4], "C"),
    );

    let src = _internal_setter.prepare(
      // oxfmt-ignore
      new Float32Array([
        0, 2, 0, 0,
        0, 0, 0, 0,
        0, 2, 0, 0,

        0, 0, 0, 0,
        0, 0, 0, 0,
        0, 0, 0, 0,
      ]),
      [2, 3, 4],
      get_strides([2, 3, 4], "C"),
    );

    let mapping: Projection[] = [
      { from: 0, to: null },
      { from: [0, 3, 2], to: [0, 4, 3] },
      { from: 1, to: null },
    ];

    _internal_setter.setFromChunk(dest, src, mapping);
    expect(dest.data).toStrictEqual(new Float32Array([2, 0, 0, 2]));
  });

  it("setFromChunk - complete F order", async () => {
    let dest = _internal_setter.prepare<"float32">(
      new Float32Array(2 * 3 * 4),
      [2, 3, 4],
      get_strides([2, 3, 4], "F"),
    );

    let src = _internal_setter.prepare(
      new Float32Array(2 * 2 * 2).fill(1),
      [2, 2, 2],
      get_strides([2, 2, 2], "F"),
    );

    let mapping: Projection[] = [
      { from: [0, 2, 1], to: [0, 2, 1] },
      { from: [0, 2, 1], to: [0, 2, 1] },
      { from: [0, 2, 1], to: [0, 2, 1] },
    ];

    _internal_setter.setFromChunk(dest, src, mapping);
    // oxfmt-ignore
    expect(to_c(dest).data).toStrictEqual(new Float32Array([
      1, 1, 0, 0,
      1, 1, 0, 0,
      0, 0, 0, 0,

      1, 1, 0, 0,
      1, 1, 0, 0,
      0, 0, 0, 0,
    ]));
  });

  it("setFromChunk - F order", async () => {
    let dest = _internal_setter.prepare<"float32">(
      new Float32Array(2 * 3 * 4),
      [2, 3, 4],
      get_strides([2, 3, 4], "F"),
    );

    let src = _internal_setter.prepare(
      new Float32Array([2, 0, 0, 2]),
      [4],
      get_strides([4], "F"),
    );

    let mapping: Projection[] = [
      { to: 0, from: null },
      { to: [0, 3, 2], from: [0, 4, 3] },
      { to: 1, from: null },
    ];

    _internal_setter.setFromChunk(dest, src, mapping);
    // oxfmt-ignore
    expect(to_c(dest).data).toStrictEqual(new Float32Array([
      0, 2, 0, 0,
      0, 0, 0, 0,
      0, 2, 0, 0,

      0, 0, 0, 0,
      0, 0, 0, 0,
      0, 0, 0, 0,
    ]));
  });

  it("setFromChunk - dest=F order, src=C order", async () => {
    let dest = _internal_setter.prepare<"float32">(
      new Float32Array(2 * 3 * 4),
      [2, 3, 4],
      get_strides([2, 3, 4], "F"),
    );

    let src = _internal_setter.prepare(
      new Float32Array([2, 0, 0, 2]),
      [4],
      get_strides([4], "C"),
    );

    let mapping: Projection[] = [
      { to: 0, from: null },
      { to: [0, 3, 2], from: [0, 4, 3] },
      { to: 1, from: null },
    ];

    _internal_setter.setFromChunk(dest, src, mapping);
    // oxfmt-ignore
    expect(to_c(dest).data).toStrictEqual(new Float32Array([
      0, 2, 0, 0,
      0, 0, 0, 0,
      0, 2, 0, 0,

      0, 0, 0, 0,
      0, 0, 0, 0,
      0, 0, 0, 0,
    ]));
  });

  it("setFromChunk - dest=C order, src=F order", async () => {
    let dest = _internal_setter.prepare<"float32">(
      new Float32Array(2 * 3 * 4),
      [2, 3, 4],
      get_strides([2, 3, 4], "C"),
    );

    let src = _internal_setter.prepare(
      new Float32Array([2, 0, 0, 2]),
      [4],
      get_strides([4], "F"),
    );

    let mapping: Projection[] = [
      { to: 0, from: null },
      { to: [0, 3, 2], from: [0, 4, 3] },
      { to: 1, from: null },
    ];

    _internal_setter.setFromChunk(dest, src, mapping);
    // oxfmt-ignore
    expect(dest.data).toStrictEqual(new Float32Array([
      0, 2, 0, 0,
      0, 0, 0, 0,
      0, 2, 0, 0,

      0, 0, 0, 0,
      0, 0, 0, 0,
      0, 0, 0, 0,
    ]));
  });
});
