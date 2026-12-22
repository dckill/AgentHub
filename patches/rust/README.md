# GLib 0.18.5

GTK 3 requires the 0.18 ABI. This copy of the crates.io source retains its MIT license.
Original crate SHA-256 is `233daaf6e83ae6a12a52055f568f9d7cf4671dabb78ff9560ab6da230ce00ee5`.
The only source change backports the mutable output pointer in
`VariantStrIter::impl_get` for [GHSA-wrw7-89jp-8q8g](https://github.com/advisories/GHSA-wrw7-89jp-8q8g).
Remove this override once the desktop stack uses GLib 0.20 or later.
