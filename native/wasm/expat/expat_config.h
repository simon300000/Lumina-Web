/* SPDX-License-Identifier: AGPL-3.0-only */
/* The settings of the expat in CPython 3.12.16: its XML_* features are in pyexpat.features. */
#ifndef EXPAT_CONFIG_H
#define EXPAT_CONFIG_H 1

#define BYTEORDER 1234

#define XML_NS 1
#define XML_DTD 1
#define XML_GE 1
#define XML_CONTEXT_BYTES 1024

/* As in CPython, the caller always sets the hash salt, so expat never uses its own entropy. */
#define XML_POOR_ENTROPY 1

#endif
