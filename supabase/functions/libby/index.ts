// Deprecated: Libby does not provide a public tags API.
Deno.serve(() =>
  new Response(JSON.stringify({ error: "Libby tags endpoint removed" }), {
    status: 410,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
  })
);
