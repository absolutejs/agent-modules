import {
  recordAgentDiscoveryFailure,
  recordAgentDiscoveryProblem,
  recordAgentDiscoverySuccess,
  type AgentDiscoveryFailureKind,
  type AgentDiscoveryHealthSeries,
} from "./healthLog";

const SERVER_ERROR = 500;

/* What an HTTP status says about the service that answered. Undefined: it
 * worked, or the request was ours to get wrong. */
const answerKind = (
  status: number,
  clientErrorsCount: boolean,
): AgentDiscoveryFailureKind | undefined => {
  if (status >= SERVER_ERROR) return "down";
  if (status === 429) return "busy";
  if (!clientErrorsCount || status < 400) return undefined;
  if (status === 401) return "credentials";
  if (status === 403) return "permission";
  return "rejected";
};

/** Runs a request for `@absolutejs/agent-discovery/health`: a fetcher that
 *  throws is recorded by its error, an answer by its status. Client errors
 *  count only for a service the app depends on (a registry), never for a
 *  remote agent's own host. */
export const recordAgentDiscoveryRequest = async (
  series: AgentDiscoveryHealthSeries,
  key: string,
  request: () => Promise<Response>,
  clientErrorsCount: boolean,
) => {
  let response: Response;
  try {
    response = await request();
  } catch (error) {
    recordAgentDiscoveryFailure(series, key, error);
    throw error;
  }
  const kind = answerKind(response.status, clientErrorsCount);
  if (kind) recordAgentDiscoveryProblem(series, key, kind);
  else if (response.ok) recordAgentDiscoverySuccess(series, key);
  return response;
};
