# Notable brand assets

[Open the brand sheet](./index.html) to compare the light and dark logos, app icons and loading screens.

The folder holds a lavender page. Its front carries a handwritten lowercase **n**. Use the black folder on a light surface and the white folder on a dark surface. The wordmark uses Inter at weight 600 with −0.055 em tracking.

| Asset | Use |
| --- | --- |
| [Adaptive mark](./logo/mark.svg) | Browser tabs and other contexts that follow the system theme |
| [Light background](./logo/mark-light-bg.svg) and [dark background](./logo/mark-dark-bg.svg) | A fixed surface colour |
| [Single-colour mark](./logo/mark-mono.svg) | Inline SVG that inherits the text colour |
| [Wordmark](./logo/wordmark.svg) | Outlined lettering for use without the font |
| [Horizontal](./logo/lockup-horizontal-light-bg.svg) and [stacked](./logo/lockup-stacked-light-bg.svg) logos | Full logo on light backgrounds. Use the matching dark-bg files on dark surfaces. |
| [Light](./icon/app-icon-light.svg) and [dark](./icon/app-icon-dark.svg) app icons | Rounded launchers |
| [Maskable icon](./icon/app-icon-maskable.svg) | Launchers that apply their own crop |

## App integration

[The favicon](../../public/favicon.svg) is the source for the folder drawing. It follows the system theme unless a URL fragment selects `#light` or `#dark`. [The boot screen](../../index.html) and [the app](../../src/components/NotableLogo.tsx) use those fragments to match the saved appearance setting. The loading pulse respects reduced motion.

Keep the copies in `logo/mark.svg` and `icon/favicon.svg` in sync with the favicon when changing the drawing. Render the light app icon at 192 and 512 px, and the maskable icon at 512 px for the [web app manifest](../../public/manifest.webmanifest). The Apple touch icon is 180 px with a solid white background and square corners. Use [the wordmark helper](../../scripts/gen-wordmark.py) to obtain new outlines after changing the typeface.
