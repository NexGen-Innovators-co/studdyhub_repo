// api/sitemap.js
// Dynamic sitemap for public pages and public social posts/groups.
const SITE_URL = 'https://studdyhub.vercel.app';

const STATIC_ROUTES = [
  { path: '/', changeFreq: 'daily', priority: 1.0 },
  { path: '/about-us', changeFreq: 'monthly', priority: 0.8 },
  { path: '/blogs', changeFreq: 'weekly', priority: 0.8 },
  { path: '/contact', changeFreq: 'monthly', priority: 0.7 },
  { path: '/integrations', changeFreq: 'monthly', priority: 0.7 },
  { path: '/documentation-page', changeFreq: 'monthly', priority: 0.8 },
  { path: '/user-guide-page', changeFreq: 'monthly', priority: 0.8 },
  { path: '/api', changeFreq: 'monthly', priority: 0.7 },
  { path: '/careers', changeFreq: 'monthly', priority: 0.6 },
  { path: '/privacy-policy', changeFreq: 'yearly', priority: 0.5 },
  { path: '/terms-of-service', changeFreq: 'yearly', priority: 0.5 },
];

const escapeXml = (value) =>
  String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

const toDate = (value) => {
  if (!value) return new Date().toISOString();
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
};

const buildXml = (routes) => `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${routes
      .map(
        (route) => `  <url>
    <loc>${escapeXml(`${SITE_URL}${route.path}`)}</loc>
    <lastmod>${escapeXml(route.lastModified)}</lastmod>
    <changefreq>${escapeXml(route.changeFreq)}</changefreq>
    <priority>${escapeXml(route.priority)}</priority>
  </url>`
      )
      .join('\n')}
</urlset>
`;

export default async function handler(req, res) {
  try {
    const today = new Date().toISOString();
    const dynamicRoutes = [];

    const supabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
    const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.VITE_SUPABASE_ANON_KEY;

    if (supabaseUrl && supabaseKey) {
      try {
        const { createClient } = await import('@supabase/supabase-js');
        const supabase = createClient(supabaseUrl, supabaseKey);

        // Public social posts
        const { data: publicPosts } = await supabase
          .from('social_posts')
          .select('id, updated_at, created_at')
          .eq('privacy', 'public')
          .order('created_at', { ascending: false })
          .limit(100);

        (publicPosts || []).forEach((post) => {
          dynamicRoutes.push({
            path: `/social/post/${post.id}`,
            lastModified: toDate(post.updated_at || post.created_at),
            changeFreq: 'weekly',
            priority: 0.6,
          });
        });

        // Public study groups
        const { data: publicGroups } = await supabase
          .from('social_groups')
          .select('id, updated_at, created_at')
          .eq('privacy', 'public')
          .order('created_at', { ascending: false })
          .limit(100);

        (publicGroups || []).forEach((group) => {
          dynamicRoutes.push({
            path: `/social/group/${group.id}`,
            lastModified: toDate(group.updated_at || group.created_at),
            changeFreq: 'weekly',
            priority: 0.6,
          });
        });
      } catch {
        // Continue with static routes only.
      }
    }

    const staticRoutes = STATIC_ROUTES.map((route) => ({
      ...route,
      lastModified: today,
    }));

    const xml = buildXml([...staticRoutes, ...dynamicRoutes]);

    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=3600');
    res.status(200).send(xml);
  } catch {
    const xml = buildXml([
      {
        path: '/',
        lastModified: new Date().toISOString(),
        changeFreq: 'daily',
        priority: 1.0,
      },
    ]);

    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.status(200).send(xml);
  }
}
