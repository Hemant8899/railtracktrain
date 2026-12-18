import { createFileRoute } from "@tanstack/react-router";
import { getLiveTrain } from "@/lib/railstar.functions";

function indiaDate() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

export const Route = createFileRoute("/api/native/train/$number")({
  server: {
    handlers: {
      GET: async ({ request, params }) => {
        const number = params.number;
        const searchParams = new URL(request.url).searchParams;
        const date = searchParams.get("date") ?? indiaDate();
        const liveOnly = searchParams.get("liveOnly") === "1";
        const viaCloudflare = searchParams.get("viaCloudflare") === "1";
        if (!/^\d{5}$/.test(number) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
          return Response.json(
            { train: null, error: "Enter a valid five-digit train number and YYYY-MM-DD journey date.", code: "INVALID_REQUEST" },
            { status: 400 },
          );
        }
        try {
          const result = await getLiveTrain({ data: { number, date, liveOnly, viaCloudflare } });
          return Response.json(result, {
            status: result.train ? 200 : result.status >= 400 ? result.status : 502,
            headers: { "Cache-Control": "no-store" },
          });
        } catch (error) {
          console.error("Native Railstar train API failed:", error);
          return Response.json(
            { train: null, error: "Unable to load live train status. Please try again.", code: "NATIVE_API_ERROR" },
            { status: 502, headers: { "Cache-Control": "no-store" } },
          );
        }
      },
    },
  },
});
