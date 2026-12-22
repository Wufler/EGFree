// Keep unknown API requests out of the page and Server Action handlers.
function notFound() {
  return Response.json({ error: "Not found" }, { status: 404 });
}

export { notFound as GET, notFound as POST };
