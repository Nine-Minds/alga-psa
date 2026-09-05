import BackButton from '@/components/common/BackButton';
import {
  MasterTermsBody,
  MASTER_TERMS_TITLE,
} from '@alga-psa/client-portal/agreements/masterTerms';

export default function MasterTerms() {
  return (
    <div className="min-h-screen bg-gray-100 py-12 px-4">
      <div className="bg-white p-8 rounded-lg shadow-lg max-w-4xl mx-auto">
        <h1 className="text-3xl font-bold text-primary-600 mb-2">NINE MINDS</h1>
        <h2 className="text-2xl font-bold text-gray-800 mb-4">{MASTER_TERMS_TITLE}</h2>
        <p className="text-sm text-gray-500 mb-8">Last Updated: April 22, 2026</p>

        {/* Shared with the client-portal clickwrap — see
            @alga-psa/client-portal/agreements/masterTerms. */}
        <MasterTermsBody />

        <BackButton
          id="master-terms-back-button"
          className="mt-8 px-4 py-2 bg-gray-600 text-white rounded-md shadow hover:bg-gray-700 transition"
        >
          Go Back
        </BackButton>
      </div>
    </div>
  );
}
