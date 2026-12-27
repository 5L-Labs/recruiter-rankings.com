# recruiter-rankings.com
Private Website for Recruiter Rankings.com



Open Question - Let Recruiters Rank you (Why not?)

## Developer Guidelines
For detailed architecture, setup, and contribution guidelines, please refer to [AGENTS.md](AGENTS.md).

**Where the code lives**: active development is the Next.js app in `modern_app/`
(canonical app: `modern_app/website/`). The retired Rails app and Jekyll site were
removed from `main` by RR-35 and live on in Git history; see `openspec/project.md` →
Application Boundaries.


#Recruiter Rankings Workflows
Data Objects

Company (URL, Sector, Industry, Name)
Person -> (Linked In, Email, Name)
Role -> (URL, Title, Description, Recruiting Company(Company), Target Company(Company), Date, Comp, RecruiterTake)
Security (Person, AccessToken (email, twillio, github etc))


Events 
Interaction -> (Recruiter (Person), Target(Person), Role, Experience)
Experience -> (Interaction, Rating, Experience, WouldRecommend)


Reports
Need Rate Limiting for Authenticated Humans / Bots

No-Auth - SourcingCompany, Roles, ExperienceReviewAggregate
AuthenticatedHuman - Two per month, Aggregate score for recruiterCompany 
AuthenticatedHuman - Search on email - five per day - Score for person across companies
AuthenticatedHuman - Search on LinkedIn - five per day
Score for person across companies

AuthenticatedBot - One per six months, Aggregate score for recruiterCompany 

PaidAuthenticatedHuman - 

OpenEmbeddings 


Recruiting Company
Time Recruiting (if we know)
Person -> (Linked In, Email, Name)
Recruiting For Company
Recruiting For Role
Aggregate Score

## Database Backups

Backups of the modern app's store: see `modern_app/docs/BACKUP-RESTORE.md`.

The production Rails database still serves production until the RR-35 cutover. Until
then its backups keep running from the Raspberry Pi container in `scripts/` (daily
`pg_dump` to R2), verified monthly by `.github/workflows/backup.yml`; see
`docs/BACKUP.md`, `docs/RUNBOOK_RESTORE.md` and `docs/DATA_RETENTION.md`. All of these
are deleted at cutover.




I show up with a Name, email, or company

Linked in URL -> Exact Match
Name -> Exact Match
Company Name -> Rolled-Up Match
