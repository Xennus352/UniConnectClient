'use client';

import PageLayout from '@/components/shared/PageLayout';
import UserManagementSection from '@/components/shared/UserManagementSection';

export default function StudentAffairUserAdministrativeOfficersPage() {
  return (
    <PageLayout role="student-affair">
      <UserManagementSection target="administrative-officers" />
    </PageLayout>
  );
}
