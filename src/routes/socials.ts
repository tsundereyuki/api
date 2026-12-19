import { Elysia } from "elysia"
import { socials } from "../lib/socials"

export const socialsRoute = new Elysia({ prefix: "/socials" }).get(
  "/:name",
  {
    detail: {
      summary: "Open a social profile",
      description: "Redirects a known social name to its configured profile URL.",
      tags: ["Utilities"],
    },
  },
  ({ params, set, redirect }) => {
    const url = socials[params.name]

    if (!url) {
      set.status = 404
      return { error: "Social not found" }
    }

    return redirect(url, 302)
  },
)
