import PageLayout from '@/components/shared/PageLayout';
import { LabTimetableSection } from '@/components/shared/LabTimetableSection';

export default function LabTimetablePage() {
  return (
    <PageLayout role="student">
      <LabTimetableSection studentMode />
    </PageLayout>
  );
}
