# The DS9 website

A static page for Particles: `index.html`, the logo in `assets/`, and
`particles.json`. No build step and no SDK calls. Fonts come from Google Fonts.

Look at it locally:

```fish
python3 -m http.server 8765 --directory site
```

Deploy it (the owner does this, after review):

```fish
particles deploy site --name ds9
```

The setup steps on the page follow `ds9 setup` and docs/setup.md. When either
changes, change the page too.
