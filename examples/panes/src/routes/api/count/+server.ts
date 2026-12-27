let count = 0;
/** A new number each time the server is asked: the browser may keep it. */
export const GET = () => new Response(String(++count), { headers: { 'cache-control': 'max-age=3600' } });
