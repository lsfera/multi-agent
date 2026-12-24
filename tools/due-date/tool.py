"""Works out when an invoice must be paid. Everything is in this file and in the `holidays` package: nothing is asked of
any other system, and nothing is kept between calls."""

from datetime import date, timedelta
from typing import Annotated

import holidays
from pydantic import BaseModel, Field

COUNTRIES = holidays.list_supported_countries(include_aliases=True)
MOST_DAYS = 366


class Due(BaseModel):
    known: bool
    due: str | None = None
    weekday: str | None = None
    # Why it is later than the days alone say: the days that were skipped.
    moved: str | None = None
    problem: str | None = None


def no(problem: str) -> Due:
    return Due(known=False, problem=problem)


def payment_due(
    invoice_date: Annotated[str, Field(description="The invoice's date, as YYYY-MM-DD")],
    days: Annotated[int, Field(description="How many days there are to pay, such as 30")],
    country: Annotated[str, Field(description="Two letter code of the country whose holidays count, such as IT")],
    region: Annotated[
        str | None,
        Field(description="Code of the region, where holidays differ inside the country, such as BY in DE or ENG in GB"),
    ] = None,
) -> Due:
    """Works out the day an invoice must be paid. It counts all days from the invoice's date; if the last one is a weekend
    day or a public holiday there, the next working day counts. Without a region, only holidays of the whole country do."""
    try:
        start = date.fromisoformat(invoice_date)
    except ValueError:
        return no("The invoice's date is not a date: write it as YYYY-MM-DD")
    if not 0 <= days <= MOST_DAYS:
        return no(f"The days to pay are from 0 to {MOST_DAYS}")
    code = country.upper()
    if code not in COUNTRIES:
        return no("That country is not known: give its two letter code, such as IT")
    try:
        calendar = holidays.country_holidays(code, subdiv=region or None, language="en_US")
    except NotImplementedError:
        known = ", ".join(holidays.country_holidays(code).subdivisions)
        return no(f"That region is not known. Those of {code}: {known}" if known else f"{code} has no regions: leave it out")

    def covered(day: date) -> bool:
        return calendar.start_year <= day.year <= calendar.end_year

    unknown = no(f"Holidays of {code} are known from {calendar.start_year} to {calendar.end_year} only")
    if not covered(start):
        return unknown
    day = start + timedelta(days=days)
    skipped = []
    # Also right where people work on some Saturdays to make up for a holiday.
    while not calendar.is_working_day(day):
        skipped.append(f"{day} is {calendar.get(day) or day.strftime('a %A')}")
        day += timedelta(days=1)
    # Past the last year known, a holiday looks like any other day.
    if not covered(day):
        return unknown
    return Due(known=True, due=str(day), weekday=day.strftime("%A"), moved="; ".join(skipped) or None)


TOOLS = [payment_due]
