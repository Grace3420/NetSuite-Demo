/**
 * @NApiVersion 2.1
 * @NScriptType MapReduceScript
 * Summary: The script automates invoice OCR / Bill processing in NetSuite by retrieving PDF files from the file cabinet,
 *          attaches files to corresponding records (Invoice or Vendor Bill), and emails customers only for Invoices.
 *          Generalized — access controlled via Script Deployment Audience tab.
 * 
 * Author - Jivesh Sehgal
 * Date - July 22 2026
 * Version - V_1_1
 * ─────────────────────────────────────────────────────────────────────────────
 */
define(['N/runtime', 'N/search', 'N/file', 'N/documentCapture', 'N/llm', 'N/record', 'N/email', 'N/log'], function(runtime, search, file, documentCapture, llm, record, email, log) {

    // ── SCRIPT PARAMETERS ─────────────────────────────────────────────────────
    const getScriptParameters = (script) => {
        return {
            SOURCE_FOLDER_ID  : script.getParameter('custscript_ocr_source_folder_id'),
            APPLIED_FOLDER_ID : script.getParameter('custscript_ocr_applied_folder_id'),
            FAILED_FOLDER_ID  : script.getParameter('custscript_ocr_failed_folder_id'),
            RECIPIENT         : script.getParameter('custscript_ocr_recipient'),
            EMAIL_AUTHOR_ID   : script.getParameter('custscript_ocr_email_author_id')
        };
    };

    const getInputData = () => {
        const script = runtime.getCurrentScript();
        const { SOURCE_FOLDER_ID } = getScriptParameters(script);
        return search.create({
            type: 'file',
            filters: [['folder', 'anyof', SOURCE_FOLDER_ID], 'AND', ['filetype', 'anyof', 'PDF']]
        });
    };

    const map = (context) => {
        context.write(context.key, context.key);
    };

    const reduce = (context) => {
        const script = runtime.getCurrentScript();
        const { APPLIED_FOLDER_ID, FAILED_FOLDER_ID, EMAIL_AUTHOR_ID } = getScriptParameters(script);
        const fileId = context.key;

        let fileObj = file.load({ id: fileId });
        const fileName = fileObj.name;
        const fileUrl = fileObj.url;

        try {
            const text = documentCapture.documentToText({ file: fileObj });

            // LLM module extracts Internal ID from document
            const response = llm.generateText({
                prompt: 'Find the "Internal ID". Return ONLY the numbers. If there is no label "Internal ID", return "NONE". Text: ' + text,
                documents: [{ id: fileId, data: text }]
            });

            let internalId = response.text.replace(/\D/g, '');

            if (!internalId || internalId === "") {
                throw new Error('No Internal ID label found in PDF');
            }

            // Determine if it's an Invoice or Vendor Bill 
            const transLookup = search.lookupFields({
                type: 'transaction',
                id: internalId,
                columns: ['recordtype', 'entity', 'tranid']
            });

            if (!transLookup || !transLookup.recordtype) {
                throw new Error('Transaction ID ' + internalId + ' not found in NetSuite.');
            }

            const recType = transLookup.recordtype;
            const tranId = transLookup.tranid;
            const entityId = transLookup.entity[0]?.value;

            // Attaches the Pdf file to the detected record type (Invoice or Vendor Bill)
            record.attach({
                record: { type: 'file', id: fileId },
                to: { type: recType, id: internalId }
            });

            log.audit('Success', 'Attached file ' + fileId + ' to ' + recType + ' ID: ' + internalId);

            //  Only send email if the record is an INVOICE ---
            if (recType === 'invoice') {
                if (entityId) {
                    const customerLookup = search.lookupFields({
                        type: record.Type.CUSTOMER,
                        id: entityId,
                        columns: ['email']
                    });

                    const customerEmail = customerLookup.email;

                    if (customerEmail) {
                        const invoiceEmailBody = `
                            <html>
                                <head>
                                    <style>
                                        body { font-family: Arial, sans-serif; color: #333; }
                                        .header { background-color: #10b981; color: white; padding: 20px; border-radius: 5px; margin-bottom: 20px; }
                                        .header h2 { margin: 0; }
                                        table { width: 100%; border-collapse: collapse; margin: 20px 0; }
                                        th { background-color: #f0f0f0; padding: 12px; text-align: left; font-weight: bold; border-bottom: 2px solid #ddd; }
                                        td { padding: 10px; border-bottom: 1px solid #ddd; }
                                        .summary { background-color: #f9f9f9; padding: 15px; border-radius: 5px; margin: 20px 0; }
                                        .footer { color: #666; font-size: 12px; margin-top: 20px; }
                                    </style>
                                </head>
                                <body>
                                    <div class="header">
                                        <h2>✅ Document Attached to Invoice #${tranId}</h2>
                                    </div>

                                    <p>Dear Customer,</p>

                                    <p>A new document has been attached to your Invoice record. Please find the file attached to this email.</p>

                                    <table>
                                        <tr>
                                            <th>Field</th>
                                            <th>Details</th>
                                        </tr>
                                        <tr>
                                            <td>Invoice Number</td>
                                            <td>${tranId}</td>
                                        </tr>
                                        <tr>
                                            <td>Internal ID</td>
                                            <td>${internalId}</td>
                                        </tr>
                                    </table>

                                    <div class="footer">
                                        <p>This is an automated email from the Invoice Processing System.<br>
                                        Please do not reply to this email.</p>
                                    </div>
                                </body>
                            </html>`;

                        email.send({
                            author: EMAIL_AUTHOR_ID,
                            recipients: customerEmail,
                            subject: 'Document Attached to Invoice #' + tranId,
                            body: invoiceEmailBody,
                            attachments: [fileObj],
                            isHTML: true,
                            relatedRecords: {
                                transactionId: internalId,
                                entityId: entityId
                            }
                        });
                        log.audit('Email Sent', 'Invoice file sent to customer: ' + customerEmail);
                    } else {
                        log.error('Email Not Sent', 'No email address found for Customer ID: ' + entityId);
                    }
                }
            } else if (recType === 'vendorbill') {
                log.audit('Vendor Bill Processed', 'File attached to Vendor Bill. Skipping email notification.');
            }

            fileObj.folder = APPLIED_FOLDER_ID;

        } catch (e) {
            log.error('Process Failed', e.message);
            fileObj.folder = FAILED_FOLDER_ID;
            context.write('FAILED_FILE', JSON.stringify({ 
                name: fileName, 
                url: fileUrl, 
                reason: e.message 
            }));
        }

        fileObj.save();
    };

    const summarize = (context) => {
        const script = runtime.getCurrentScript();
        const { RECIPIENT, EMAIL_AUTHOR_ID } = getScriptParameters(script);
        if (!RECIPIENT) return;

        let failedFileRows = '';
        let hasFailures = false;

        context.output.iterator().each(function (key, value) {
            if (key === 'FAILED_FILE') {
                hasFailures = true;
                const data = JSON.parse(value);
                failedFileRows += `
                    <tr>
                        <td style="padding: 10px; border-bottom: 1px solid #ddd;"><a href="${data.url}">${data.name}</a></td>
                        <td style="padding: 10px; border-bottom: 1px solid #ddd; color: #ef4444; font-weight: bold;">Failed</td>
                        <td style="padding: 10px; border-bottom: 1px solid #ddd;">${data.reason}</td>
                    </tr>`;
            }
            return true;
        });

        if (hasFailures) {
            const failureEmailBody = `
                <html>
                    <head>
                        <style>
                            body { font-family: Arial, sans-serif; color: #333; }
                            .header { background-color: #ef4444; color: white; padding: 20px; border-radius: 5px; margin-bottom: 20px; }
                            .header h2 { margin: 0; }
                            table { width: 100%; border-collapse: collapse; margin: 20px 0; }
                            th { background-color: #f0f0f0; padding: 12px; text-align: left; font-weight: bold; border-bottom: 2px solid #ddd; }
                            td { padding: 10px; border-bottom: 1px solid #ddd; }
                            .warning-box { background-color: #fef3c7; border-left: 4px solid #f59e0b; padding: 15px; margin: 20px 0; border-radius: 5px; }
                            .action-box { background-color: #dbeafe; border-left: 4px solid #3b82f6; padding: 15px; margin: 20px 0; border-radius: 5px; }
                            .footer { color: #666; font-size: 12px; margin-top: 20px; }
                        </style>
                    </head>
                    <body>
                        <div class="header">
                            <h2>❌ PDF Attachment Failed Summary</h2>
                        </div>

                        <p>Dear User,</p>

                        <p>The following files failed to attach. Please review and re-upload:</p>

                        <table>
                            <tr>
                                <th>File Name</th>
                                <th>Status</th>
                                <th>Reason</th>
                            </tr>
                            ${failedFileRows}
                        </table>

                        <div class="warning-box">
                            <strong>⚠️ Action Required:</strong><br>
                            Please review the failed files listed above to identify the issues and re-upload them.
                        </div>

                        <div class="action-box">
                            <strong>Next Steps:</strong><br>
                            1. Verify the PDF contains a valid "Internal ID" label<br>
                            2. Ensure the Internal ID exists as a transaction in NetSuite<br>
                            3. Check that the file is a valid, readable PDF<br>
                            4. Correct the issues and re-upload the files for reprocessing
                        </div>

                        <div class="footer">
                            <p>This is an automated email from the PDF Attachment Processing System.<br>
                            Please do not reply to this email.</p>
                        </div>
                    </body>
                </html>`;

            email.send({
                author: EMAIL_AUTHOR_ID,
                recipients: RECIPIENT,
                subject: 'PDF Attachment Failed Summary',
                body: failureEmailBody,
                isHTML: true
            });
        }
    };

    return { getInputData, map, reduce, summarize };
});