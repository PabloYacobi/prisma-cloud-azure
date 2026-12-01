// Azure Function (Node.js, v4 programming model): queue trigger on
// `synthesis-requests`. Replaces the old KEDA-scaled Container Apps Job.
//
// Identity-based connection, no connection string: the app settings
//   SynthesisQueue__queueServiceUri = https://<account>.queue.core.windows.net
//   SynthesisQueue__credential      = managedidentity
//   SynthesisQueue__clientId        = <client id of the user-assigned identity>
// are set in infra/main.bicep. The identity has "Storage Queue Data Contributor".
import { app } from '@azure/functions';
import { synthesisRequestHandler } from './handler.js';

app.storageQueue('synthesisRequest', {
  queueName: '%QUEUE_NAME%',
  connection: 'SynthesisQueue',
  handler: synthesisRequestHandler,
});
