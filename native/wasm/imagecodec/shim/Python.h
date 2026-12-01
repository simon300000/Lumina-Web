// SPDX-License-Identifier: AGPL-3.0-only
// The few CPython names that Pillow's libImaging refers to. Image storage and
// the codecs never call the interpreter; only unused Arrow code does.
#pragma once
#include <limits.h>
#include <math.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef ptrdiff_t Py_ssize_t;
typedef struct _object PyObject;
#define PY_SSIZE_T_MAX PTRDIFF_MAX
#define Py_INCREF(o) ((void)(o))
#define Py_DECREF(o) ((void)(o))
#define PyErr_Clear() ((void)0)
#define PyExc_ValueError NULL
#define PyErr_Format(...) NULL
static inline void *
PyCapsule_GetPointer(PyObject *capsule, const char *name) {
    (void)capsule;
    (void)name;
    return NULL;
}
