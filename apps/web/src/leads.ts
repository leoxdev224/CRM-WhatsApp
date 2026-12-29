export const leadStages = { incoming: 'Lead entrante', converted: 'Convertido', lost: 'Lead perdido' } as const;
export type LeadStage = keyof typeof leadStages;
