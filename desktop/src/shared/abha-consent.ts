/**
 * ABHA enrolment consent (ABDM M1, CRT_ABHA_102). The terms and the
 * declarations are shown word for word before the Aadhaar number leaves the
 * computer, and nothing is sent until every required box is ticked. Text from
 * ABDM's M1 skill (`hiecm.concept.m1-abha-consent`), private-entity wording:
 * a private facility drops the word "government" from the declarations.
 */

/** Recorded in `enrol/byAadhaar` as `consent: { code, version }`. */
export const ABHA_ENROL_CONSENT = { code: 'abha-enrollment', version: '1.4' } as const;

export const ABHA_TERMS_TITLE = 'Terms and Conditions';

export const ABHA_TERMS_TEXT = 'I, hereby declare that I am voluntarily sharing my Aadhaar number and demographic information issued by UIDAI, with National Health Authority (NHA) for the sole purpose of creation of ABHA number. I understand that my ABHA number can be used and shared for purposes as may be notified by ABDM from time to time including provision of healthcare services. Further, I am aware that my personal identifiable information (Name, Address, Age, Date of Birth, Gender and Photograph) may be made available to the entities working in the National Digital Health Ecosystem (NDHE) which inter alia includes stakeholders and entities such as healthcare professionals (e.g. doctors), facilities (e.g. hospitals, laboratories) and data fiduciaries (e.g. health programmes), which are registered with or linked to the Ayushman Bharat Digital Mission (ABDM), and various processes there under. I authorize NHA to use my Aadhaar number for performing Aadhaar based authentication with UIDAI as per the provisions of the Aadhaar (Targeted Delivery of Financial and other Subsidies, Benefits and Services) Act, 2016 for the aforesaid purpose. I understand that UIDAI will share my e-KYC details, or response of “Yes” with NHA upon successful authentication. I have been duly informed about the option of using other IDs apart from Aadhaar; however, I consciously choose to use Aadhaar number for the purpose of availing benefits across the NDHE. I am aware that my personal identifiable information excluding Aadhaar number / VID number can be used and shared for purposes as mentioned above. I reserve the right to revoke the given consent at any point of time as per provisions of Aadhaar Act and Regulations.';

export interface AbhaDeclaration {
    text: string;
    /** Must be ticked to create an ABHA by Aadhaar. */
    required: boolean;
}

/**
 * The five declarations, each with its own box. The second (creation with a
 * document other than Aadhaar) stays unticked in an Aadhaar flow; NalamDesk
 * does not offer that route, so it is shown and locked.
 */
export const ABHA_DECLARATIONS: readonly AbhaDeclaration[] = [
    { required: true, text: 'I am voluntarily sharing my Aadhaar Number / Virtual ID issued by the Unique Identification Authority of India (“UIDAI”), and my demographic information for the purpose of creating an Ayushman Bharat Health Account number (“ABHA number”) and Ayushman Bharat Health Account address (“ABHA Address”). I authorize NHA to use my Aadhaar number / Virtual ID for performing Aadhaar based authentication with UIDAI as per the provisions of the Aadhaar (Targeted Delivery of Financial and other Subsidies, Benefits and Services) Act, 2016 for the aforesaid purpose. I understand that UIDAI will share my e-KYC details, or response of “Yes” with NHA upon successful authentication.' },
    { required: false, text: 'I intend to create Ayushman Bharat Health Account Number (“ABHA number”) and Ayushman Bharat Health Account address (“ABHA Address”) using document other than Aadhaar.' },
    { required: true, text: 'I consent to usage of my ABHA address and ABHA number for linking of my legacy (past) health records and those which will be generated during this encounter.' },
    { required: true, text: 'I authorize the sharing of all my health records with healthcare provider(s) for the purpose of providing healthcare services to me during this encounter.' },
    { required: true, text: 'I consent to the anonymization and subsequent use of my health records for public health purposes.' }
];

export const abhaWorkerConfirmation = (workerName: string) =>
    `I, ${workerName || 'the healthcare worker'}, confirm that I have duly informed and explained the beneficiary of the contents of consent for aforementioned purposes.`;

export const abhaBeneficiaryConfirmation = (beneficiaryName: string) =>
    `I, ${beneficiaryName || 'the beneficiary'}, have been explained about the consent as stated above and hereby provide my consent for the aforementioned purposes.`;

/** What the desk sends with the enrolment OTP request. */
export interface AbhaConsentInput {
    termsAgreed: boolean;
    /** One entry per declaration, in order. */
    declarations: boolean[];
    workerConfirmed: boolean;
    beneficiaryConfirmed: boolean;
    beneficiaryName?: string;
}

/**
 * Refuses an enrolment whose consent is incomplete: terms agreed, every
 * required declaration ticked, the document-other-than-Aadhaar one left
 * unticked, and both confirmations in.
 */
export function assertAbhaConsent(consent: unknown): AbhaConsentInput {
    const c = (consent || {}) as Partial<AbhaConsentInput>;
    const declarations = Array.isArray(c.declarations) ? c.declarations.map((v) => v === true) : [];
    const complete = c.termsAgreed === true
        && declarations.length === ABHA_DECLARATIONS.length
        && ABHA_DECLARATIONS.every((d, i) => declarations[i] === d.required)
        && c.workerConfirmed === true
        && c.beneficiaryConfirmed === true;
    if (!complete) {
        throw new Error('The patient must agree to the ABHA terms and declarations before the Aadhaar number is sent.');
    }
    return {
        termsAgreed: true,
        declarations,
        workerConfirmed: true,
        beneficiaryConfirmed: true,
        beneficiaryName: String(c.beneficiaryName || '').trim().slice(0, 120)
    };
}

/** The audit line that records who agreed and who confirmed; no Aadhaar number. */
export function abhaConsentAuditDetail(consent: AbhaConsentInput, worker: { id?: unknown; username?: unknown; name?: unknown }): string {
    const workerName = String(worker?.name || worker?.username || 'unknown').slice(0, 120);
    return `ABHA enrolment consent v${ABHA_ENROL_CONSENT.version}: terms agreed, declarations `
        + `${consent.declarations.map((v) => (v ? 'Y' : 'N')).join('')}, beneficiary ${consent.beneficiaryName || 'unnamed'} confirmed, `
        + `explained by ${workerName} (user ${String(worker?.id ?? '?')})`;
}
