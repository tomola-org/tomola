# Use a village as your organization's blog

A public village can be the home of your organization's articles, with translations and discussion available to readers on the forum. Your existing website can link to the village or display a list of its recent posts.

1. On a site with villages and public reading enabled, create an organization or topic village. Choose a name, description and address (for example, `https://forum.example.org/v/garden`).
2. Invite your writers from the village management section. In an invitation-only public village, only its members can post, while anyone can read. In an open village, other members can join.
3. Publish existing articles as topics in the village, with their titles and original text. Check the article and its links on the forum. Add new articles to the same village as you publish them.
4. Link to the village from your website's blog page. If your site redirects old article URLs, redirect each one to the corresponding topic URL on the forum so that existing links keep working.

## Display recent posts

In the village's management section, find **Embed on your site** and copy the code into an HTML block on your website. For example:

```html
<iframe src="https://forum.example.org/v/garden/embed" title="Garden" loading="lazy" style="width:100%;height:480px;border:0"></iframe>
```

The list displays titles (or the beginning of a titleless post), dates and authors, newest first. It scrolls inside the frame, and links open the articles and village in a new tab. You can adjust the height in the style attribute.

The URL accepts these query parameters.

- `lang` chooses a language enabled by the forum, such as `ja` or `en`. Available translations are used, with originals as a fallback. By default, the visitor's browser language is used when possible.
- `limit` selects 1–30 posts (10 by default).
- `theme=dark` selects a dark background (light by default).

For example, `https://forum.example.org/v/garden/embed?lang=en&limit=5&theme=dark`. Language villages also support the same URL, using their slug, such as `/v/en/embed`.

If your website is generated from a server or build process, you can instead read the RSS feed at `https://forum.example.org/v/garden/feed.xml` and render a list in your own site's template. The feed supports the `lang` parameter.

Include in your website's privacy information that visitors' browsers connect to the forum to load the embedded list, sending their IP address and referrer information to the forum server.
